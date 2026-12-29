import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { buildSchema, type GraphQLSchema } from 'graphql';
import type { OpenAPISecurityConfig, ServerConfig } from '../types/index.js';
import { getUserDao } from '../dao/index.js';
import {
  applySecurityToClient,
  fetchOAuth2ClientCredentialsToken,
  hasValidOAuth2Token,
  setAuthorizationHeader,
  type OAuth2SecurityConfig,
} from '../utils/httpSecurity.js';
import { buildOperationTool, GraphQLOperationError } from '../utils/graphqlTools.js';
import { readGraphQLDocument } from '../utils/graphqlSources.js';
import { parseJsonKeepingNumbers } from '../utils/faithfulNumber.js';
import { formatOpenApiErrorData } from '../utils/openApiResponse.js';
import { isSafePassthroughHeader, parsePassthroughHeader } from '../utils/passthroughHeaders.js';
import { sanitizeStringForLogging } from '../utils/serialization.js';
import { assertSafeUrl, ssrfConnectionOptions } from '../utils/ssrf.js';

export interface GraphQLToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  document: string;
  warnings: string[];
}

export interface GraphQLToolResult {
  body: unknown;
  hasErrors: boolean;
}

interface GraphQLClientOptions {
  persistOAuth2Token?: (oauth2: OpenAPISecurityConfig['oauth2']) => Promise<void> | void;
}

/**
 * Exposes a fixed set of predefined GraphQL query operations as MCP tools
 * (#1657). Unlike the OpenAPI client there is no document discovery: the schema
 * and every operation are supplied by configuration, so a tool set is fully
 * determined before the first request and can be validated up front.
 */
export class GraphQLClient {
  private httpClient: AxiosInstance;
  private tools: GraphQLToolInfo[] = [];
  private warnings: string[] = [];
  private endpoint?: string;
  private allowInternalNetworks = false;
  private staticCookieHeader?: string;
  private oauth2TokenRequest?: Promise<string | undefined>;
  private readonly persistOAuth2Token?: GraphQLClientOptions['persistOAuth2Token'];

  constructor(
    private config: ServerConfig,
    options: GraphQLClientOptions = {},
  ) {
    this.persistOAuth2Token = options.persistOAuth2Token;
    // Credentials are applied to instance defaults, never to a baseURL-derived
    // origin, so a redirect cannot carry them to another host.
    this.httpClient = axios.create({
      timeout: config.options?.timeout || 30000,
      maxRedirects: 0,
      headers: {
        'Content-Type': 'application/json',
        // Static headers also carry the values a principal bound through a
        // credential template, so dropping them would send unauthenticated calls.
        ...config.headers,
      },
    });
    const { staticCookieHeader } = applySecurityToClient(this.httpClient, config.graphql?.security);
    this.staticCookieHeader = staticCookieHeader;
  }

  async initialize(): Promise<void> {
    const ownerUser = this.config.owner
      ? await getUserDao().findByUsername(this.config.owner)
      : null;
    this.allowInternalNetworks = !!ownerUser?.isAdmin;

    if (!this.config.url) {
      throw new Error('GraphQL server requires an endpoint url');
    }
    this.endpoint = await assertSafeUrl(this.config.url, {
      allowInternal: this.allowInternalNetworks,
    });

    await this.ensureOAuth2AccessToken();

    const sourceContext = {
      root: this.config.graphql?.root,
      allowLocalFiles: this.allowInternalNetworks,
    };
    const schemaSource = await readGraphQLDocument(
      { inline: this.config.graphql?.schema, path: this.config.graphql?.schemaPath },
      sourceContext,
      'schema',
    );
    let schema: GraphQLSchema;
    try {
      schema = buildSchema(schemaSource);
    } catch (error) {
      throw new Error(`Failed to load GraphQL schema: ${(error as Error).message}`, {
        cause: error,
      });
    }

    const tools: GraphQLToolInfo[] = [];
    const seen = new Set<string>();
    const operations = this.config.graphql?.operations ?? [];
    for (const [index, operation] of operations.entries()) {
      const label = `operation ${index + 1}`;
      try {
        const source = await readGraphQLDocument(
          { inline: operation.document, path: operation.path },
          sourceContext,
          label,
        );
        const tool = buildOperationTool(schema, source, {
          description: operation.description,
        });
        if (seen.has(tool.name)) {
          throw new Error(`Duplicate GraphQL operation name '${tool.name}'`);
        }
        seen.add(tool.name);
        tools.push(tool);
      } catch (error) {
        throw error instanceof GraphQLOperationError
          ? new GraphQLOperationError(`${label}: ${error.message}`, { cause: error })
          : error;
      }
    }

    this.tools = tools;
    this.warnings = tools.flatMap((tool) => tool.warnings);
  }

  getTools(): GraphQLToolInfo[] {
    return this.tools;
  }

  getWarnings(): string[] {
    return this.warnings;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    passthroughHeaders?: Record<string, string>,
  ): Promise<GraphQLToolResult> {
    const tool = this.tools.find((candidate) => candidate.name === toolName);
    if (!tool) {
      throw new Error(`Unknown GraphQL tool '${toolName}'`);
    }
    if (!this.endpoint) {
      throw new Error('GraphQL client is not initialized');
    }

    const variables: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(args ?? {})) {
      if (value !== undefined) {
        variables[name] = value;
      }
    }

    const headers: Record<string, string> = {};
    if (passthroughHeaders && this.config.graphql?.passthroughHeaders) {
      for (const entry of this.config.graphql.passthroughHeaders) {
        const { source, target } = parsePassthroughHeader(entry);
        if (isSafePassthroughHeader(entry) && passthroughHeaders[source]) {
          headers[target] = passthroughHeaders[source];
        }
      }
    }
    if (this.staticCookieHeader) {
      headers['Cookie'] = this.staticCookieHeader;
    }

    await this.ensureOAuth2AccessToken();

    const requestConfig: AxiosRequestConfig = {
      ...ssrfConnectionOptions(this.allowInternalNetworks),
      method: 'post',
      url: this.endpoint,
      data: JSON.stringify({
        query: tool.document,
        variables,
        operationName: tool.name,
      }),
      // Status handling is taken over here so a failure surfaces as a plain
      // GraphQL request error instead of an axios error object; a 2xx body is
      // still inspected for `errors` below.
      validateStatus: () => true,
      // Parse the body here rather than with axios' JSON.parse, which rounds
      // 64-bit integers (Long and BigInt scalars) before they reach the model.
      responseType: 'text',
      transformResponse: [
        (data: unknown) => {
          if (typeof data !== 'string' || !data) return data;
          try {
            return parseJsonKeepingNumbers(data);
          } catch {
            return data;
          }
        },
      ],
    };
    if (Object.keys(headers).length > 0) {
      requestConfig.headers = headers;
    }

    const response = await this.httpClient.request(requestConfig);
    const body = response.data;
    const errors = (body as { errors?: unknown } | null)?.errors;
    const hasErrors = Array.isArray(errors) && errors.length > 0;
    if (response.status < 200 || response.status >= 300) {
      // GraphQL over HTTP answers validation and variable errors with a 4xx
      // whose body is a regular GraphQL response; surface its `errors` so the
      // caller can see what was wrong with the request.
      if (hasErrors) {
        return { body, hasErrors };
      }
      const details = sanitizeStringForLogging(formatOpenApiErrorData(body, response.headers));
      throw new Error(
        `GraphQL request failed: ${response.status} ${response.statusText ?? ''}`.trim() +
          (details ? ` ${details}` : ''),
      );
    }

    return { body, hasErrors };
  }

  private getOAuth2Config(): OAuth2SecurityConfig | undefined {
    const security = this.config.graphql?.security;
    return security?.type === 'oauth2' ? security.oauth2 : undefined;
  }

  private async ensureOAuth2AccessToken(): Promise<string | undefined> {
    const oauth2 = this.getOAuth2Config();
    if (!oauth2) {
      return undefined;
    }
    if (hasValidOAuth2Token(oauth2)) {
      setAuthorizationHeader(this.httpClient, oauth2.token);
      return oauth2.token;
    }
    if (!oauth2.tokenUrl || !oauth2.clientId) {
      return undefined;
    }
    if (!this.oauth2TokenRequest) {
      this.oauth2TokenRequest = this.refreshOAuth2Token(oauth2).finally(() => {
        this.oauth2TokenRequest = undefined;
      });
    }
    return this.oauth2TokenRequest;
  }

  private async refreshOAuth2Token(oauth2: OAuth2SecurityConfig): Promise<string> {
    const { token, expiresAt } = await fetchOAuth2ClientCredentialsToken({
      oauth2,
      httpClient: this.httpClient,
      allowInternal: this.allowInternalNetworks,
    });

    oauth2.token = token;
    if (typeof expiresAt === 'number') {
      oauth2.expiresAt = expiresAt;
    } else {
      delete oauth2.expiresAt;
    }
    setAuthorizationHeader(this.httpClient, token);
    await this.persistOAuth2Token?.({ ...oauth2 });
    return token;
  }
}
