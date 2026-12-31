import { isSafePassthroughHeader, parsePassthroughHeader } from '../utils/passthroughHeaders.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { AxiosHeaders } from 'axios';
import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { CookieJar } from 'tough-cookie';
import SwaggerParser from '@apidevtools/swagger-parser';
import * as yaml from 'js-yaml';
import { OpenAPIV3 } from 'openapi-types';
import { ServerConfig, OpenAPISecurityConfig, OpenAPIDeclaredSecurity } from '../types/index.js';
import {
  assertSafeUrl,
  UnsafeUrlError,
  createRedirectValidatingFetch,
  ssrfConnectionOptions,
} from '../utils/ssrf.js';
import { getUserDao } from '../dao/index.js';
import { sanitizeStringForLogging, createSafeJSON } from '../utils/serialization.js';
import { fromOpenApiSchema } from '../utils/openApiSchema.js';
import {
  applySecurityToClient,
  fetchOAuth2ClientCredentialsToken,
  hasValidOAuth2Token,
  setAuthorizationHeader,
  type OAuth2SecurityConfig,
} from '../utils/httpSecurity.js';
import {
  buildMultipartParts,
  encodeFormUrlEncoded,
  makeMultipartBodySchemaModelFriendly,
  selectRequestBodyContent,
  serializeMultipartBody,
  type RequestBodyContentSelection,
} from '../utils/openApiRequestBody.js';
import { decodeOpenApiResponse, formatOpenApiErrorData } from '../utils/openApiResponse.js';

export interface OpenAPIToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  operationId: string;
  method: string;
  path: string;
  parameters?: OpenAPIV3.ParameterObject[];
  requestBody?: OpenAPIV3.RequestBodyObject;
  responses?: OpenAPIV3.ResponsesObject;
  // Set when the operation or its path declares servers of its own.
  baseUrl?: string;
}

type OpenAPIOAuth2Config = OAuth2SecurityConfig;

// Result of mapping one declared OpenAPI security scheme onto MCPHub's model
// (#1077). `ok: false` carries a human reason so the form can explain why the
// spec's auth cannot be represented rather than silently ignoring it.
interface MappedSecurityScheme {
  ok: boolean;
  prefill?: OpenAPISecurityConfig;
  summary: string;
  unsupportedReason?: string;
  cookieHint?: boolean;
}

interface OpenAPIClientOptions {
  getPersonalAccessToken?: (rejectedToken?: string) => Promise<string>;
  persistOAuth2Token?: (oauth2: OpenAPISecurityConfig['oauth2']) => Promise<void> | void;
}

// Encodes a substituted path parameter following OpenAPI's default
// `style: simple, explode: false`: primitives whole, arrays and objects part
// by part, joined with literal commas (#1083).
function encodePathParameterValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((item) => encodeURIComponent(String(item))).join(',');
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, val]) => `${encodeURIComponent(key)},${encodeURIComponent(String(val))}`)
      .join(',');
  }
  return encodeURIComponent(String(value));
}

// Encodes only what a cookie value cannot hold (RFC 6265 cookie-octet), such as ';',
// which would start another cookie. Many servers do not percent-decode cookies, so
// '=' or '/' of a base64 token must stay as they are.
function encodeCookieParameterValue(value: unknown): string {
  return stringifyQueryItem(value).replace(
    /[^\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+/g,
    encodeURIComponent,
  );
}

// Separators of the query styles that can join an array or object into one value.
// Pipes and spaces have to be percent-encoded in a URL, commas do not.
const QUERY_SEPARATORS: Record<string, string> = {
  form: ',',
  spaceDelimited: '%20',
  pipeDelimited: '%7C',
};

function stringifyQueryItem(item: unknown): string {
  return item !== null && typeof item === 'object' ? JSON.stringify(item) : String(item);
}

// Path Item parameters apply to every operation under that path; an operation
// parameter with the same name and location overrides the path-level one.
function mergeOperationParameters(
  pathLevel: OpenAPIV3.PathItemObject['parameters'],
  operationLevel: OpenAPIV3.OperationObject['parameters'],
): OpenAPIV3.ParameterObject[] | undefined {
  if (!pathLevel?.length) {
    return operationLevel as OpenAPIV3.ParameterObject[] | undefined;
  }
  const merged = new Map<string, OpenAPIV3.ParameterObject>();
  for (const param of [...pathLevel, ...(operationLevel ?? [])] as OpenAPIV3.ParameterObject[]) {
    merged.set(`${param.in}:${param.name}`, param);
  }
  return [...merged.values()];
}

export class OpenAPIClient {
  private httpClient: AxiosInstance;
  // Explicit spec security uses a separate client so API headers and query
  // interceptors are isolated from the document download.
  private specHttpClient?: AxiosInstance;
  private spec: OpenAPIV3.Document | null = null;
  private tools: OpenAPIToolInfo[] = [];
  private baseUrl: string;
  private securityConfig?: OpenAPISecurityConfig;
  private readonly getPersonalAccessToken?: (rejectedToken?: string) => Promise<string>;
  private readonly persistOAuth2Token?: OpenAPIClientOptions['persistOAuth2Token'];
  private oauth2TokenRequest?: Promise<string | undefined>;
  // Per-session cookie jars for the dynamic Set-Cookie login flow. Keyed by
  // downstream MCP sessionId so authenticated state never crosses users or
  // sessions. In-memory only; never persisted.
  private readonly cookieJars = new Map<string, CookieJar>();
  private static readonly MAX_COOKIE_JARS = 1000;
  // Static cookie from `apiKey.in: 'cookie'` config, merged into the Cookie
  // header at call time. Seeded into each session jar so a dynamic Set-Cookie
  // of the same name can override it.
  private staticCookieHeader?: string;
  // Same, but sourced from `specSecurity` and applied only to the spec
  // document download (#1079).
  private specStaticCookieHeader?: string;
  // Resolved in initialize(): admin-owned servers may target internal services
  // and skip the SSRF internal-IP blocklist.
  private allowInternalNetworks = false;
  // Records the most recent SSRF rejection raised while resolving external
  // $refs. SwaggerParser wraps resolver failures in its own ResolverError and
  // drops the original cause, so initialize() uses this to re-throw the real
  // UnsafeUrlError to callers.
  private refGuardRejection?: UnsafeUrlError;

  constructor(
    private config: ServerConfig,
    options: OpenAPIClientOptions = {},
  ) {
    if (!config.openapi?.url && !config.openapi?.schema) {
      throw new Error('OpenAPI URL or schema is required');
    }

    // Initial baseUrl, will be updated from OpenAPI servers field in initialize().
    // It is only used to resolve relative request paths (see callTool), never
    // installed as the axios instance's default baseURL. Each request's
    // effective URL is SSRF-validated explicitly before dispatch, so a
    // user-derived default baseURL must not taint this.httpClient — CodeQL
    // tracks a client's default baseURL as the host of every request it makes.
    this.baseUrl = config.openapi?.url ? this.extractBaseUrl(config.openapi.url) : '';
    this.getPersonalAccessToken = options.getPersonalAccessToken;
    this.securityConfig = options.getPersonalAccessToken ? undefined : config.openapi.security;
    this.persistOAuth2Token = options.persistOAuth2Token;

    this.httpClient = this.createHttpClient(config);
    const mainCookie = this.applySecurityToClient(this.httpClient, this.securityConfig);
    this.staticCookieHeader = mainCookie.staticCookieHeader;

    const specSecurity = config.openapi?.specSecurity;
    if (specSecurity) {
      // The dynamic OAuth2 client-credentials flow persists refreshed tokens
      // back into `security`, so `specSecurity` only supports a static token.
      if (
        (specSecurity.type === 'oauth2' && !specSecurity.oauth2?.token) ||
        (specSecurity.type === 'openIdConnect' && !specSecurity.openIdConnect?.token)
      ) {
        throw new Error(
          'openapi.specSecurity: oauth2/openIdConnect requires a pre-obtained token; dynamic token fetch is only supported for openapi.security',
        );
      }
      this.specHttpClient = this.createHttpClient(config, specSecurity.type !== 'none');
      const specCookie = this.applySecurityToClient(this.specHttpClient, specSecurity);
      this.specStaticCookieHeader = specCookie.staticCookieHeader;
    }
  }

  // Shared instance factory so the main client and the spec-download client
  // get identical base behavior: no redirects and OpenAPI array query serialization.
  private createHttpClient(config: ServerConfig, includeStaticHeaders = true): AxiosInstance {
    return axios.create({
      timeout: config.options?.timeout || 30000,
      maxRedirects: 0,
      // Serialize array query params per OpenAPI's default `style: form, explode: true`
      // (`id=a&id=b`) instead of axios's bracket form `id[]=a&id[]=b` (#1080).
      paramsSerializer: { indexes: null },
      headers: {
        'Content-Type': 'application/json',
        ...(includeStaticHeaders ? config.headers : undefined),
      },
    });
  }

  private extractBaseUrl(specUrl: string): string {
    try {
      const url = new URL(specUrl);
      return `${url.protocol}//${url.host}`;
    } catch {
      // If specUrl is a relative path, assume current host
      return '';
    }
  }

  // Both `security` and `specSecurity` (#1079) go through the shared helper so
  // the two credential slots behave identically to other HTTP-backed clients.
  private applySecurityToClient(
    client: AxiosInstance,
    securityConfig?: OpenAPISecurityConfig,
  ): { staticCookieHeader?: string } {
    return applySecurityToClient(client, securityConfig);
  }

  private setAuthorizationHeader(client: AxiosInstance, token?: string): void {
    setAuthorizationHeader(client, token);
  }

  private getOAuth2Config(): OpenAPIOAuth2Config | undefined {
    return this.securityConfig?.type === 'oauth2' ? this.securityConfig.oauth2 : undefined;
  }

  private getDefaultAuthorizationHeader(): string | undefined {
    const authorization = this.httpClient.defaults?.headers?.common?.['Authorization'];
    return typeof authorization === 'string' ? authorization : undefined;
  }

  private async invalidateRefreshableOAuth2Token(): Promise<boolean> {
    const oauth2 = this.getOAuth2Config();
    if (!oauth2?.tokenUrl || !oauth2.clientId) {
      return false;
    }

    delete oauth2.token;
    delete oauth2.expiresAt;

    if (this.config.openapi?.security?.oauth2) {
      this.config.openapi.security.oauth2 = oauth2;
    }

    this.setAuthorizationHeader(this.httpClient, undefined);
    await this.persistOAuth2Token?.({ ...oauth2 });
    return true;
  }

  private hasValidOAuth2Token(oauth2: OpenAPIOAuth2Config): boolean {
    return hasValidOAuth2Token(oauth2);
  }

  private async updateOAuth2TokenState(token: string, expiresAt?: number): Promise<void> {
    const oauth2 = this.getOAuth2Config();
    if (!oauth2) {
      return;
    }

    oauth2.token = token;

    if (typeof expiresAt === 'number') {
      oauth2.expiresAt = expiresAt;
    } else {
      delete oauth2.expiresAt;
    }

    if (this.config.openapi?.security?.oauth2) {
      this.config.openapi.security.oauth2 = oauth2;
    }

    this.setAuthorizationHeader(this.httpClient, token);
    await this.persistOAuth2Token?.(oauth2);
  }

  private async fetchOAuth2ClientCredentialsToken(oauth2: OpenAPIOAuth2Config): Promise<string> {
    const { token, expiresAt } = await fetchOAuth2ClientCredentialsToken({
      oauth2,
      httpClient: this.httpClient,
      allowInternal: this.allowInternalNetworks,
    });

    await this.updateOAuth2TokenState(token, expiresAt);
    return token;
  }

  private async ensureOAuth2AccessToken(): Promise<string | undefined> {
    const oauth2 = this.getOAuth2Config();
    if (!oauth2) {
      return undefined;
    }

    if (this.hasValidOAuth2Token(oauth2)) {
      this.setAuthorizationHeader(this.httpClient, oauth2.token);
      return oauth2.token;
    }

    if (!oauth2.tokenUrl || !oauth2.clientId) {
      if (oauth2.token) {
        this.setAuthorizationHeader(this.httpClient, oauth2.token);
      }
      return oauth2.token;
    }

    if (!this.oauth2TokenRequest) {
      this.oauth2TokenRequest = this.fetchOAuth2ClientCredentialsToken(oauth2).finally(() => {
        this.oauth2TokenRequest = undefined;
      });
    }

    return this.oauth2TokenRequest;
  }

  async initialize(): Promise<void> {
    try {
      // Resolve whether this server's owner is an admin first; admin-owned
      // servers may legitimately target internal services and skip the SSRF
      // blocklist. Needed before the URL fetch so the spec-download guard is
      // scoped the same way as callTool's.
      const ownerUser = this.config.owner
        ? await getUserDao().findByUsername(this.config.owner)
        : null;
      this.allowInternalNetworks = !!ownerUser?.isAdmin;

      // Obtain/refresh the OAuth2 access token up front so it authenticates the
      // document download (for url configs) and is ready for later API calls.
      // No-op when no OAuth2 security is configured.
      await this.ensureOAuth2AccessToken();

      // Reset the external-$ref guard marker so a rejection from THIS
      // dereference pass is never confused with a stale one.
      this.refGuardRejection = undefined;

      // Parse and dereference the OpenAPI specification
      if (this.config.openapi?.url) {
        // SwaggerParser's own resolver is bypassed for the main document so
        // its (unauthenticated) headers never see the credentials; external
        // $ref resolution still uses that resolver and therefore receives no
        // auth by default.
        const specUrl = this.config.openapi.url;
        const safeSpecUrl = await assertSafeUrl(specUrl, {
          allowInternal: this.allowInternalNetworks,
        });
        const requestConfig: AxiosRequestConfig = {
          ...ssrfConnectionOptions(this.allowInternalNetworks),
          responseType: 'text',
          transformResponse: [(data: unknown) => data],
        };
        // Download through the client whose credentials match the spec
        // endpoint: the dedicated specHttpClient for explicit `specSecurity`,
        // otherwise the main client whose defaults already carry
        // `security` (and the apiKey-in-query interceptor). Uses maxRedirects:
        // 0 so credentials are never forwarded across a cross-origin redirect;
        // external $ref resolution keeps using the unauthenticated resolver
        // from guardedRefResolveOptions below.
        const specClient = this.specHttpClient ?? this.httpClient;
        const specCookie = this.specHttpClient
          ? this.specStaticCookieHeader
          : this.staticCookieHeader;
        // The static apiKey.in:'cookie' value is otherwise only injected in
        // callTool; apply it here so cookie-protected spec URLs load.
        if (specCookie) {
          requestConfig.headers = { Cookie: specCookie };
        }
        const response = await specClient.get(safeSpecUrl, requestConfig);
        const raw = typeof response.data === 'string' ? response.data : String(response.data);
        this.spec = (await SwaggerParser.dereference(
          safeSpecUrl,
          this.parseSpecDocument(raw),
          this.guardedRefResolveOptions(),
        )) as OpenAPIV3.Document;
      } else if (this.config.openapi?.schema) {
        // For schema object, we need to pass it as a cloned object
        this.spec = (await SwaggerParser.dereference(
          JSON.parse(JSON.stringify(this.config.openapi.schema)),
          this.guardedRefResolveOptions(),
        )) as OpenAPIV3.Document;
      } else {
        throw new Error('Either OpenAPI URL or schema must be provided');
      }

      // Update baseUrl from OpenAPI servers field
      this.updateBaseUrlFromServers();

      this.extractTools();
    } catch (error) {
      // Let SSRF rejections propagate as-is so callers can distinguish a blocked
      // target from a parse/auth failure (matches callTool's handling).
      if (error instanceof UnsafeUrlError) {
        throw error;
      }
      // SwaggerParser wraps resolver failures (including our SSRF guard
      // rejections) in its own ResolverError and drops the cause — surface the
      // real UnsafeUrlError when the guarded $ref resolver flagged one.
      if (this.refGuardRejection) {
        throw this.refGuardRejection;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to load OpenAPI specification: ${sanitizeStringForLogging(errorMessage)}`,
        { cause: error },
      );
    }
  }

  // Parse a fetched spec body into an object. JSON first (stricter errors for
  // malformed JSON), YAML fallback so protected YAML documents work without
  // relying on SwaggerParser's own fetch (which cannot carry our credentials).
  private parseSpecDocument(raw: string): any {
    try {
      return JSON.parse(raw);
    } catch {
      return yaml.load(raw);
    }
  }

  // SwaggerParser options that replace its built-in resolvers so EVERY external
  // $ref target is validated by the SSRF guard before any request leaves the
  // process. Without this, a non-admin-supplied spec could point $refs at
  // internal addresses (IMDS, RFC1918, loopback) or local files and have their
  // contents embedded into the dereferenced schema served back to clients.
  // Admin-owned servers keep the same allowInternal escape hatch as the main
  // document download and callTool.
  private guardedRefResolveOptions(): Record<string, unknown> {
    const rejectUnsafe = (err: UnsafeUrlError): never => {
      this.refGuardRejection = err;
      throw err;
    };
    return {
      resolve: {
        http: {
          order: 1,
          canRead: (file: { url: string }) => /^https?:\/\//i.test(file.url),
          read: async (file: { url: string }): Promise<string> => {
            let safeRefUrl: string;
            try {
              safeRefUrl = await assertSafeUrl(file.url, {
                allowInternal: this.allowInternalNetworks,
              });
            } catch (error) {
              rejectUnsafe(error as UnsafeUrlError);
              return '';
            }
            // Plain fetch, NOT this.httpClient: default auth headers and
            // interceptors must never be forwarded cross-origin to $ref
            // targets (#1044). Redirects are followed manually with every hop
            // re-validated by the guard.
            const safeFetch = createRedirectValidatingFetch(
              (url, init) => fetch(url, init),
              this.allowInternalNetworks,
            );
            const response = await safeFetch(safeRefUrl, { method: 'GET', headers: {} });
            const buf = await response.arrayBuffer();
            return new TextDecoder().decode(buf);
          },
        },
        file: {
          order: 1,
          canRead: true,
          read: async (file: { url: string }): Promise<string> => {
            if (!this.allowInternalNetworks) {
              rejectUnsafe(
                new UnsafeUrlError(
                  `Blocked local file reference in specification: ${sanitizeStringForLogging(file.url)}`,
                ),
              );
            }
            return readFile(new URL(file.url), 'utf8');
          },
        },
      },
    };
  }

  private generateOperationName(method: string, path: string): string {
    // Clean path, remove parameter brackets and special characters
    const cleanPath = path
      .replace(/\{[^}]+\}/g, '') // Remove {param} format parameters
      .replace(/[^\w/]/g, '') // Remove special characters, keep alphanumeric and slashes
      .split('/')
      .filter((segment) => segment.length > 0) // Remove empty segments
      .map((segment) => segment.toLowerCase()) // Convert to lowercase
      .join('_'); // Join with underscores

    // Convert method to lowercase and combine with path
    const methodName = method.toLowerCase();
    return `${methodName}_${cleanPath || 'root'}`;
  }

  private updateBaseUrlFromServers(): void {
    this.baseUrl = this.resolveServerUrl(this.spec?.servers) ?? this.baseUrl;
  }

  // Resolves the first of the declared servers, or undefined when there is none
  // or its URL is relative and the spec has no source URL to resolve it against.
  private resolveServerUrl(servers?: OpenAPIV3.ServerObject[]): string | undefined {
    const server = servers?.[0];
    if (!server) {
      return undefined;
    }

    let serverUrl = server.url;

    // OpenAPI server URLs may contain {variable} templates that must be
    // substituted with the variable's `default` before use (e.g. seerr declares
    // `url: '{server}/api/v1'` with `variables.server.default`). Without
    // substitution the literal '{server}/api/v1' is misclassified as a relative
    // path and glued onto the spec source host, 404-ing every tool call.
    if (server.variables) {
      for (const [name, variable] of Object.entries(server.variables)) {
        if (variable?.default !== undefined) {
          serverUrl = serverUrl.split(`{${name}}`).join(variable.default);
        }
      }
    }

    // If it's a relative path, combine with original spec URL
    if (serverUrl.startsWith('/')) {
      // Relative path, use protocol and host from original spec URL
      if (this.config.openapi?.url) {
        const originalUrl = new URL(this.config.openapi.url);
        return `${originalUrl.protocol}//${originalUrl.host}${serverUrl}`;
      }
    } else if (serverUrl.startsWith('http://') || serverUrl.startsWith('https://')) {
      // Absolute path
      return serverUrl;
    } else {
      // Relative path but doesn't start with /, so it is relative to the spec document.
      // An empty URL keeps meaning the root of the spec host.
      if (this.config.openapi?.url) {
        const originalUrl = new URL(this.config.openapi.url);
        // './' keeps a value like 'localhost:8080' a path instead of a URL scheme.
        const { pathname } = new URL(serverUrl ? `./${serverUrl}` : '/', originalUrl);
        // callTool would read leading double slashes as another host.
        const basePath = pathname.replace(/^\/+/, '/');
        return `${originalUrl.protocol}//${originalUrl.host}${basePath}`;
      }
    }
    return undefined;
  }

  private extractTools(): void {
    if (!this.spec?.paths) {
      return;
    }

    this.tools = [];
    const generatedNames = new Set<string>(); // Used to ensure generated names are unique

    for (const [path, pathItem] of Object.entries(this.spec.paths)) {
      if (!pathItem) continue;

      const methods = [
        'get',
        'post',
        'put',
        'delete',
        'patch',
        'head',
        'options',
        'trace',
      ] as const;

      for (const method of methods) {
        const declaredOperation = pathItem[method] as OpenAPIV3.OperationObject | undefined;
        if (!declaredOperation) continue;
        const operation: OpenAPIV3.OperationObject = {
          ...declaredOperation,
          parameters: mergeOperationParameters(pathItem.parameters, declaredOperation.parameters),
        };

        // Generate operation name: use operationId first, otherwise generate unique name
        let operationName: string;
        if (operation.operationId) {
          operationName = operation.operationId;
        } else {
          operationName = this.generateOperationName(method, path);

          // Ensure name uniqueness, add numeric suffix if duplicate
          let uniqueName = operationName;
          let counter = 1;
          while (generatedNames.has(uniqueName) || this.tools.some((t) => t.name === uniqueName)) {
            uniqueName = `${operationName}${counter}`;
            counter++;
          }
          operationName = uniqueName;
        }

        generatedNames.add(operationName);

        // Resolve the operation's declared request-body content type once so
        // schema advertisement below and outgoing serialization in callTool
        // stay symmetric (#1078).
        const declaredRequestBody =
          operation.requestBody && 'content' in operation.requestBody
            ? (operation.requestBody as OpenAPIV3.RequestBodyObject)
            : undefined;
        const requestBodySelection = selectRequestBodyContent(declaredRequestBody);

        let description =
          operation.summary || operation.description || `${method.toUpperCase()} ${path}`;

        // A body whose content type the hub cannot serialize used to produce a
        // silent zero-argument tool that models would retry forever. Mark such
        // operations visibly in the description instead (#1078).
        if (declaredRequestBody && !requestBodySelection) {
          const declaredTypes = Object.keys(declaredRequestBody.content ?? {}).join(', ');
          description += ` [Unsupported request body content type(s): ${declaredTypes} — only application/json, +json types, application/x-www-form-urlencoded and multipart/form-data can be sent by MCPHub.]`;
        }

        const tool: OpenAPIToolInfo = {
          name: operationName,
          description,
          // SwaggerParser.dereference turns recursive $ref schemas into live
          // circular references on the dereferenced spec objects. generateInputSchema
          // references those objects directly, so without sanitization every
          // downstream serializer (tokenCost, getServerConfig, MCP ListTools,
          // embeddings) throws "Converting circular structure to JSON". See #959.
          inputSchema: fromOpenApiSchema(
            createSafeJSON(
              this.generateInputSchema(operation, path, method as string, requestBodySelection),
            ),
          ),
          operationId: operation.operationId || operationName,
          method: method as string,
          path,
          parameters: operation.parameters as OpenAPIV3.ParameterObject[],
          requestBody: operation.requestBody as OpenAPIV3.RequestBodyObject,
          responses: operation.responses,
          // Servers of an operation, or else of its path, replace the document's.
          baseUrl: this.resolveServerUrl(
            operation.servers?.length ? operation.servers : pathItem.servers,
          ),
        };

        this.tools.push(tool);
      }
    }
  }

  private generateInputSchema(
    operation: OpenAPIV3.OperationObject,
    _path: string,
    _method: string,
    requestBodySelection: RequestBodyContentSelection | null,
  ): Record<string, unknown> {
    const schema: Record<string, unknown> = {
      type: 'object',
      properties: {},
      required: [],
    };

    const properties = schema.properties as Record<string, unknown>;
    const required = schema.required as string[];

    // Handle path parameters
    const pathParams = operation.parameters?.filter(
      (p: any) => 'in' in p && p.in === 'path',
    ) as OpenAPIV3.ParameterObject[];

    if (pathParams?.length) {
      for (const param of pathParams) {
        properties[param.name] = this.generateParameterSchema(
          param,
          `Path parameter: ${param.name}`,
        );
        if (param.required) {
          required.push(param.name);
        }
      }
    }

    // Handle query parameters
    const queryParams = operation.parameters?.filter(
      (p: any) => 'in' in p && p.in === 'query',
    ) as OpenAPIV3.ParameterObject[];

    if (queryParams?.length) {
      for (const param of queryParams) {
        properties[param.name] = this.generateParameterSchema(
          param,
          `Query parameter: ${param.name}`,
        );
        if (param.required) {
          required.push(param.name);
        }
      }
    }

    // Handle header parameters. callTool() already copies `in: header`
    // arguments into the outgoing request, so they must be advertised here too,
    // otherwise an operation whose per-call credential is a header is exposed
    // as a zero-argument tool the model cannot supply a value for.
    const headerParams = operation.parameters?.filter(
      (p: any) => 'in' in p && p.in === 'header',
    ) as OpenAPIV3.ParameterObject[];

    if (headerParams?.length) {
      for (const param of headerParams) {
        properties[param.name] = this.generateParameterSchema(
          param,
          `Header parameter: ${param.name}`,
        );
        if (param.required) {
          required.push(param.name);
        }
      }
    }

    // Handle cookie parameters, which callTool() sends in the Cookie header. A
    // cookie of the configured API key or Cookie header always wins, so it is not
    // asked for, and with cookieSession a login call may have set the cookie.
    const apiKey = this.securityConfig?.type === 'apiKey' ? this.securityConfig.apiKey : undefined;
    const apiKeyCookie = apiKey?.in === 'cookie' && apiKey.value ? apiKey.name : undefined;
    const configuredCookies = OpenAPIClient.parseCookies(this.getConfiguredCookieHeader());
    const cookieParams = operation.parameters?.filter(
      (p: any) =>
        'in' in p && p.in === 'cookie' && p.name !== apiKeyCookie && !configuredCookies.has(p.name),
    ) as OpenAPIV3.ParameterObject[];

    if (cookieParams?.length) {
      for (const param of cookieParams) {
        properties[param.name] = this.generateParameterSchema(
          param,
          `Cookie parameter: ${param.name}`,
        );
        if (param.required && !this.config.openapi?.cookieSession) {
          required.push(param.name);
        }
      }
    }

    // Handle request body. The advertised schema must match what callTool can
    // serialize, so key off the same resolved content type selection (#1078):
    // JSON and urlencoded bodies are exposed as-is; multipart bodies are
    // rewritten so binary fields accept base64-encoded strings.
    if (operation.requestBody && 'content' in operation.requestBody && requestBodySelection) {
      const requestBody = operation.requestBody as OpenAPIV3.RequestBodyObject;
      const selectedSchema = requestBodySelection.mediaType.schema;

      if (selectedSchema) {
        properties['body'] =
          requestBodySelection.contentType === 'multipart/form-data'
            ? makeMultipartBodySchemaModelFriendly(selectedSchema)
            : selectedSchema;
        if (requestBody.required) {
          required.push('body');
        }
      }
    }

    return schema;
  }

  private generateParameterSchema(
    param: OpenAPIV3.ParameterObject,
    fallbackDescription: string,
  ): OpenAPIV3.SchemaObject {
    const parameterSchema: OpenAPIV3.SchemaObject =
      param.schema && !('$ref' in param.schema) ? { ...param.schema } : { type: 'string' };

    if (param.description) {
      parameterSchema.description = param.description;
    } else if (!parameterSchema.description) {
      parameterSchema.description = fallbackDescription;
    }

    if (param.example !== undefined) {
      parameterSchema.example = param.example;
    }

    return parameterSchema;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    passthroughHeaders?: Record<string, string>,
    hasRetriedAfterUnauthorized = false,
    sessionId?: string,
  ): Promise<unknown> {
    const tool = this.tools.find((t) => t.name === toolName);
    if (!tool) {
      throw new Error(`Tool '${toolName}' not found`);
    }

    let attemptedUpstreamRequest = false;
    let authorizationUsedForRequest: string | undefined;
    let personalAccessToken: string | undefined;
    let resolvedTarget: URL | null = null;

    try {
      await this.ensureOAuth2AccessToken();

      // Build the request URL with path parameters
      let url = tool.path;
      const pathParams = tool.parameters?.filter((p) => p.in === 'path') || [];

      for (const param of pathParams) {
        const value = args[param.name];
        if (value === undefined || value === null) {
          // Path parameters are required by the OpenAPI spec; fail fast rather
          // than sending a request whose `{placeholder}` can only 404 (#1083).
          throw new Error(`Required path parameter '${param.name}' is missing`);
        }
        // Values come from model output, so encode them to keep URL-significant
        // characters ('/', '?', '#', '%') from changing the endpoint (#1083).
        url = url.replace(`{${param.name}}`, encodePathParameterValue(value));
      }

      // Build query parameters
      const queryParams: Record<string, unknown> = {};
      const queryParts: string[] = [];
      const queryParamDefs = tool.parameters?.filter((p) => p.in === 'query') || [];
      const apiKey =
        this.securityConfig?.type === 'apiKey' ? this.securityConfig.apiKey : undefined;
      const queryApiKeyName = apiKey?.in === 'query' && apiKey.value ? apiKey.name : undefined;

      for (const param of queryParamDefs) {
        const value = args[param.name];
        // The configured API key always replaces an argument with the same name.
        if (value === undefined || param.name === queryApiKeyName) continue;
        const style = param.style ?? 'form';
        const separator = QUERY_SEPARATORS[style];
        // axios already sends an object as name[key]=value, the deepObject style.
        if (value === null || typeof value !== 'object' || !separator) {
          queryParams[param.name] = value;
          continue;
        }

        // OpenAPI defaults to explode only for form-style parameters.
        const explode = param.explode ?? style === 'form';
        if (explode && !Array.isArray(value)) {
          // An exploded object sends its properties without the parameter name. They must
          // not stand in for another parameter, which may be hidden, or for the API key.
          const properties = Object.entries(value).filter(
            ([name]) =>
              name !== queryApiKeyName &&
              !queryParamDefs.some((other) => other !== param && other.name === name),
          );
          const encoded = encodeFormUrlEncoded(Object.fromEntries(properties));
          if (encoded) queryParts.push(encoded);
          continue;
        }

        const items = Array.isArray(value)
          ? value.filter((item) => item !== undefined)
          : Object.entries(value)
              .filter(([, item]) => item !== undefined && item !== null)
              .flat();
        if (!items.length) continue;
        if (!explode) {
          // Encode each item before joining so only separator commas stay literal.
          const joined = items
            .map((item) => encodeURIComponent(stringifyQueryItem(item)))
            .join(separator);
          queryParts.push(`${encodeURIComponent(param.name)}=${joined}`);
        } else {
          // Exploded arrays repeat the name in every style.
          const repeated = new URLSearchParams();
          for (const item of items) repeated.append(param.name, stringifyQueryItem(item));
          queryParts.push(repeated.toString());
        }
      }

      if (queryParts.length) {
        url += `${url.includes('?') ? '&' : '?'}${queryParts.join('&')}`;
      }

      // Prepare request configuration. Always request raw bytes (`arraybuffer`)
      // so binary HTTP responses (PDF, images, octet-stream, etc.) are never
      // silently decoded as UTF-8 and corrupted with U+FFFD (#1877).
      const requestConfig: AxiosRequestConfig = {
        method: tool.method as any,
        url,
        params: queryParams,
        responseType: 'arraybuffer',
      };

      // Add request body if applicable. Key off the operation's own spec rather
      // than a method allowlist: some APIs declare required bodies on DELETE
      // (bulk deletes), and RFC 9110 §9.3.5 permits content when the origin
      // server has indicated support for it — which a requestBody declaration
      // in its OpenAPI document is. Keeps schema advertisement and sending
      // symmetric (#1084). The body is serialized according to the content type
      // resolved from the same spec the tool schema was built from (#1078).
      let requestBodyContentType: string | undefined;
      if (args.body !== undefined && tool.requestBody) {
        const selection = selectRequestBodyContent(tool.requestBody);
        if (!selection) {
          const declaredTypes = Object.keys(tool.requestBody.content ?? {}).join(', ');
          throw new Error(
            `Tool '${toolName}' declares a request body with unsupported content type(s): ${declaredTypes}. Only application/json, +json types, application/x-www-form-urlencoded and multipart/form-data can be sent by MCPHub.`,
          );
        }

        switch (selection.contentType) {
          case 'application/json':
            requestConfig.data = args.body;
            requestBodyContentType = selection.jsonContentType;
            break;
          case 'application/x-www-form-urlencoded':
            requestConfig.data = encodeFormUrlEncoded(args.body);
            requestBodyContentType = 'application/x-www-form-urlencoded';
            break;
          case 'multipart/form-data': {
            const boundary = `----MCPHubBoundary${randomUUID().replace(/-/g, '')}`;
            // The spec is dereferenced before tools are built, so the schema
            // cannot still be a $ref here.
            const bodySchema = selection.mediaType.schema as OpenAPIV3.SchemaObject | undefined;
            const parts = buildMultipartParts(args.body, bodySchema);
            requestConfig.data = serializeMultipartBody(parts, boundary);
            // The boundary must travel with the header, so it is set explicitly
            // per request rather than left to axios.
            requestBodyContentType = `multipart/form-data; boundary=${boundary}`;
            break;
          }
        }
      }

      // Collect all headers to be sent. Every Cookie header goes to cookieHeader, as
      // axios would keep only one of them and drop the configured one.
      const allHeaders: Record<string, string> = {};
      const configuredCookieHeader = this.getConfiguredCookieHeader();
      let cookieHeader = configuredCookieHeader;
      const addHeader = (name: string, value: string) => {
        if (name.toLowerCase() === 'cookie') {
          cookieHeader = cookieHeader
            ? OpenAPIClient.mergeCookieHeader(cookieHeader, value)
            : value;
        } else {
          allHeaders[name] = value;
        }
      };

      // Add headers if any header parameters are defined
      const headerParams = tool.parameters?.filter((p) => p.in === 'header') || [];
      for (const param of headerParams) {
        const value = args[param.name];
        // null means "not given"; String(null) would send the text 'null'.
        if (value !== undefined && value !== null) {
          addHeader(param.name, String(value));
        }
      }

      // A configured cookie wins over a parameter with the same name, and so do the
      // cookies of the session and of the configured API key, which are merged in later.
      const configuredCookies = OpenAPIClient.parseCookies(configuredCookieHeader);
      const cookies = (tool.parameters?.filter((p) => p.in === 'cookie') || [])
        .filter((param) => args[param.name] !== undefined && args[param.name] !== null)
        .filter((param) => !configuredCookies.has(param.name))
        .map((param) => `${param.name}=${encodeCookieParameterValue(args[param.name])}`);
      if (cookies.length > 0) {
        addHeader('Cookie', cookies.join('; '));
      }

      // Add passthrough headers based on configuration
      if (passthroughHeaders && this.config.openapi?.passthroughHeaders) {
        for (const entry of this.config.openapi.passthroughHeaders) {
          const { source, target } = parsePassthroughHeader(entry);
          if (isSafePassthroughHeader(entry) && passthroughHeaders[source]) {
            addHeader(target, passthroughHeaders[source]);
          }
        }
      }
      if (cookieHeader) {
        allHeaders.Cookie = cookieHeader;
      }

      // Form, multipart and +json bodies override the client-wide JSON
      // Content-Type default for this request only (#1078).
      if (requestBodyContentType) {
        allHeaders['Content-Type'] = requestBodyContentType;
      }

      // Set headers if any were collected
      if (Object.keys(allHeaders).length > 0) {
        requestConfig.headers = allHeaders;
      }

      // SSRF guard: reject requests whose resolved target resolves to an
      // internal/loopback/link-local address. The baseURL and tool path are
      // both attacker-influenced (via the OpenAPI spec), so validate the
      // final URL rather than trusting either alone.
      resolvedTarget = null;
      try {
        // Join the operation path onto the server-declared base path with
        // append semantics, matching axios's combineURLs before #937 and the
        // OpenAPI servers+paths model: `new URL` reference resolution would
        // drop the base path for root-absolute paths ('/ping' against
        // 'http://host/api' resolves to '/ping'), 404-ing every tool call
        // (#1098). Absolute URLs bypass the join and resolve as-is.
        let joinedPath = String(requestConfig.url ?? '/');
        let resolveBase = tool.baseUrl ?? (this.baseUrl || undefined);
        if (resolveBase && !/^https?:\/\//i.test(joinedPath)) {
          const parsedBase = new URL(resolveBase);
          const basePath = parsedBase.pathname.replace(/\/+$/, '');
          if (basePath) {
            joinedPath = `${basePath}/${joinedPath.replace(/^\/+/, '')}`;
          }
          resolveBase = parsedBase.origin;
        }
        resolvedTarget = new URL(joinedPath, resolveBase);
      } catch {
        // relative path with no base — no host to validate; axios surfaces the error
      }
      if (resolvedTarget) {
        const safeTargetUrl = await assertSafeUrl(resolvedTarget.href, {
          allowInternal: this.allowInternalNetworks,
        });
        const safeTarget = new URL(safeTargetUrl);
        requestConfig.baseURL = safeTarget.origin;
        requestConfig.url = `${safeTarget.pathname}${safeTarget.search}`;
      }

      const cookieSessionEnabled = this.isCookieSessionEnabled(sessionId);
      // Inject cookies when either the dynamic session store is active for this
      // call or a static `apiKey.in: 'cookie'` is configured (static cookies
      // apply to every request regardless of session).
      if ((cookieSessionEnabled || this.staticCookieHeader) && resolvedTarget) {
        this.applyRequestCookies(
          requestConfig,
          resolvedTarget.href,
          cookieSessionEnabled ? sessionId : undefined,
        );
      }

      // Bound headers take precedence over tool parameters, cookies and static auth.
      if (this.config.credentialTemplate?.length) {
        const headers = AxiosHeaders.from(requestConfig.headers as Record<string, string>);
        for (const slot of this.config.credentialTemplate) {
          if (slot.target === 'headers') headers.set(slot.name, this.config.headers?.[slot.name]);
        }
        requestConfig.headers = headers;
      }
      if (this.getPersonalAccessToken) {
        // A remote specification cannot redirect personal tokens to another origin.
        const apiOrigin = new URL(
          this.config.oauth?.resource ?? this.config.openapi?.url ?? this.baseUrl,
        ).origin;
        if (resolvedTarget?.origin !== apiOrigin)
          throw new Error('OpenAPI operation is outside the personal OAuth API origin');
        const headers = AxiosHeaders.from(requestConfig.headers as Record<string, string>);
        personalAccessToken = await this.getPersonalAccessToken();
        headers.set('Authorization', 'Bearer ' + personalAccessToken);
        requestConfig.headers = headers;
      }
      authorizationUsedForRequest = this.getDefaultAuthorizationHeader();
      attemptedUpstreamRequest = true;
      Object.assign(requestConfig, ssrfConnectionOptions(this.allowInternalNetworks));
      const response = await this.httpClient.request(requestConfig);

      if (cookieSessionEnabled && resolvedTarget) {
        this.captureResponseCookies(response, resolvedTarget.href, sessionId);
      }

      return decodeOpenApiResponse(response, tool, resolvedTarget);
    } catch (error) {
      if (axios.isAxiosError(error)) {
        // Capture Set-Cookie from non-2xx responses too. With maxRedirects: 0,
        // a 3xx login redirect is surfaced as an error; 4xx logout responses
        // may expire cookies. Capture before retry/rethrow so the jar stays
        // current and the 401-retry path can re-inject updated cookies.
        if (this.isCookieSessionEnabled(sessionId) && resolvedTarget && error.response) {
          this.captureResponseCookies(error.response, resolvedTarget.href, sessionId);
        }
        if (
          attemptedUpstreamRequest &&
          error.response?.status === 401 &&
          !hasRetriedAfterUnauthorized &&
          personalAccessToken &&
          this.getPersonalAccessToken
        ) {
          await this.getPersonalAccessToken(personalAccessToken);
          return this.callTool(toolName, args, passthroughHeaders, true, sessionId);
        }
        if (
          !isReplicaMode() &&
          attemptedUpstreamRequest &&
          error.response?.status === 401 &&
          !hasRetriedAfterUnauthorized &&
          authorizationUsedForRequest &&
          authorizationUsedForRequest !== this.getDefaultAuthorizationHeader()
        ) {
          return this.callTool(toolName, args, passthroughHeaders, true, sessionId);
        }

        if (
          !isReplicaMode() &&
          attemptedUpstreamRequest &&
          error.response?.status === 401 &&
          !hasRetriedAfterUnauthorized &&
          (await this.invalidateRefreshableOAuth2Token())
        ) {
          return this.callTool(toolName, args, passthroughHeaders, true, sessionId);
        }

        const status = error.response?.status ?? 'unknown';
        const statusText = error.response?.statusText ?? 'Unknown Error';
        let responseDetails = formatOpenApiErrorData(error.response?.data, error.response?.headers);

        responseDetails = sanitizeStringForLogging(responseDetails);
        throw new Error(
          `API call failed: ${status} ${statusText}${responseDetails ? ` ${responseDetails}` : ''}`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  getTools(): OpenAPIToolInfo[] {
    return this.tools;
  }

  getSpec(): OpenAPIV3.Document | null {
    return this.spec;
  }

  // ── Declared-security resolution (#1077) ─────────────────────────────────
  //
  // The import path reads the effective `security` requirement the spec
  // declares and maps it onto MCPHub's OpenAPISecurityConfig so the form can
  // prefill type/scheme/name fields. Only structural fields are ever produced
  // — a spec cannot contain the secret, so value / credentials / token stay
  // empty for the user.

  /**
   * Resolve the effective security requirement the (already parsed) spec
   * declares and map it onto MCPHub's security model for form prefill.
   *
   * OpenAPI 3.x rules applied here:
   *  - an operation-level `security` overrides the root-level one for that
   *    operation; operations without one inherit the root requirement;
   *  - `security: []` explicitly disables auth for that scope;
   *  - each requirement is an OR-list of named schemes (from
   *    `components.securitySchemes`); a single scheme may be repeated in an
   *    AND-list with its required scopes.
   *
   * The first requirement whose scheme maps onto MCPHub's model (apiKey,
   * http/basic|bearer, oauth2, openIdConnect) is returned as `prefill`.
   */
  getDeclaredSecurity(): OpenAPIDeclaredSecurity {
    const none: OpenAPIDeclaredSecurity = {
      declared: false,
      supported: false,
      summary: '',
      alternatives: 0,
      requiresCredentials: false,
    };
    if (!this.spec) {
      return none;
    }

    const rootSecurity = Array.isArray(this.spec.security) ? this.spec.security : undefined;
    // An explicit operation-level requirement is the most specific declaration
    // in the document (it overrides the root default for that operation), so it
    // wins for prefill; the root requirement is the fallback default.
    const effective =
      this.firstOperationSecurity() ??
      (rootSecurity && rootSecurity.length > 0 ? rootSecurity : undefined);
    if (!effective || effective.length === 0) {
      return none;
    }

    const schemes = this.spec.components?.securitySchemes ?? {};
    return this.mapSecurityRequirement(effective, schemes);
  }

  // Per OpenAPI 3.x, an operation without a `security` field inherits the
  // root-level requirement. Return the first operation that declares one — the
  // most specific security statement in the document — so the prefill reflects
  // what operations actually require rather than only the root default.
  private firstOperationSecurity(): OpenAPIV3.SecurityRequirementObject[] | undefined {
    if (!this.spec?.paths) {
      return undefined;
    }
    const methods = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'trace'] as const;
    for (const pathItem of Object.values(this.spec.paths)) {
      if (!pathItem) {
        continue;
      }
      for (const method of methods) {
        const operation = pathItem[method] as OpenAPIV3.OperationObject | undefined;
        if (operation?.security && operation.security.length > 0) {
          return operation.security;
        }
      }
    }
    return undefined;
  }

  private mapSecurityRequirement(
    requirement: OpenAPIV3.SecurityRequirementObject[],
    schemes: Record<string, OpenAPIV3.ReferenceObject | OpenAPIV3.SecuritySchemeObject>,
  ): OpenAPIDeclaredSecurity {
    let firstUnsupported: OpenAPIDeclaredSecurity | undefined;
    for (const alternative of requirement) {
      for (const schemeName of Object.keys(alternative)) {
        const scheme = schemes[schemeName];
        if (!scheme || '$ref' in scheme) {
          // Unknown name or an unresolved reference — try the next alternative.
          continue;
        }
        const mapped = this.mapSecurityScheme(schemeName, scheme as OpenAPIV3.SecuritySchemeObject);
        if (mapped.ok) {
          return {
            declared: true,
            supported: true,
            prefill: mapped.prefill,
            summary: mapped.summary,
            alternatives: requirement.length,
            requiresCredentials: true,
            ...(mapped.cookieHint ? { cookieHint: true } : {}),
          };
        }
        firstUnsupported ??= {
          declared: true,
          supported: false,
          summary: mapped.summary,
          alternatives: requirement.length,
          requiresCredentials: false,
          unsupportedReason: mapped.unsupportedReason,
        };
      }
    }
    return (
      firstUnsupported ?? {
        declared: true,
        supported: false,
        summary: 'unknown security scheme',
        alternatives: requirement.length,
        requiresCredentials: false,
        unsupportedReason: 'The spec declares a security scheme MCPHub cannot recognize.',
      }
    );
  }

  private mapSecurityScheme(
    schemeName: string,
    scheme: OpenAPIV3.SecuritySchemeObject,
  ): MappedSecurityScheme {
    switch (scheme.type) {
      case 'http': {
        // The scheme name is case-insensitive (OpenAPI 3.x, RFC 9110). The spec
        // is not schema-validated, so the value may be missing or not a string.
        const httpScheme = String(scheme.scheme).toLowerCase();
        if (httpScheme === 'bearer') {
          return {
            ok: true,
            prefill: {
              type: 'http',
              http: {
                scheme: 'bearer',
                ...(scheme.bearerFormat ? { bearerFormat: scheme.bearerFormat } : {}),
              },
            },
            summary: scheme.bearerFormat ? `HTTP bearer (${scheme.bearerFormat})` : 'HTTP bearer',
          };
        }
        if (httpScheme === 'basic') {
          return {
            ok: true,
            prefill: { type: 'http', http: { scheme: 'basic' } },
            summary: 'HTTP basic',
          };
        }
        // MCPHub's form can select digest but applySecurityToClient() never
        // emits a
        // Digest header, so declaring it as prefilled would silently mislead.
        return {
          ok: false,
          summary: `HTTP ${scheme.scheme}`,
          unsupportedReason: `HTTP scheme '${scheme.scheme}' cannot be sent by MCPHub.`,
        };
      }

      case 'apiKey': {
        const location = scheme.in;
        if (location === 'header' || location === 'query' || location === 'cookie') {
          return {
            ok: true,
            prefill: { type: 'apiKey', apiKey: { name: scheme.name, in: location } },
            summary: `API key in ${location} '${scheme.name}'`,
            cookieHint: location === 'cookie',
          };
        }
        return {
          ok: false,
          summary: `API key in '${location}'`,
          unsupportedReason: `API key location '${location}' is not supported by MCPHub.`,
        };
      }

      case 'oauth2': {
        // Only flows with a token endpoint are actionable for MCPHub's
        // client-credentials token fetch; prefill it when the spec provides it.
        const tokenUrl =
          scheme.flows?.clientCredentials?.tokenUrl ||
          scheme.flows?.password?.tokenUrl ||
          scheme.flows?.authorizationCode?.tokenUrl;
        return {
          ok: true,
          prefill: {
            type: 'oauth2',
            ...(tokenUrl ? { oauth2: { tokenUrl } } : {}),
          },
          summary: 'OAuth2',
        };
      }

      case 'openIdConnect':
        return {
          ok: true,
          prefill: { type: 'openIdConnect', openIdConnect: { url: scheme.openIdConnectUrl } },
          summary: 'OpenID Connect',
        };

      default:
        return {
          ok: false,
          summary: `security scheme '${schemeName}'`,
          unsupportedReason: `Security scheme type '${(scheme as { type: string }).type}' is not supported by MCPHub.`,
        };
    }
  }

  private isCookieSessionEnabled(sessionId?: string): sessionId is string {
    return (
      !!this.config.openapi?.cookieSession && typeof sessionId === 'string' && sessionId.length > 0
    );
  }

  // Lazily create a per-session cookie jar, seeded with the static apiKey
  // cookie (if any) so it applies to every request and can be overridden by a
  // dynamic Set-Cookie of the same name.
  private getCookieJar(sessionId: string): CookieJar {
    let jar = this.cookieJars.get(sessionId);
    if (jar) {
      return jar;
    }

    // Backstop: evict the oldest jar before exceeding the cap. Session-end
    // cleanup is the primary eviction path; this guards against leaks when a
    // session is abandoned without an explicit close.
    if (this.cookieJars.size >= OpenAPIClient.MAX_COOKIE_JARS) {
      const oldest = this.cookieJars.keys().next().value;
      if (oldest !== undefined) {
        this.cookieJars.delete(oldest);
      }
    }

    jar = new CookieJar();
    if (this.staticCookieHeader && this.baseUrl) {
      try {
        jar.setCookieSync(`${this.staticCookieHeader}; Path=/`, this.baseUrl);
      } catch {
        // ignore malformed static cookie / unsuitable baseUrl
      }
    }
    this.cookieJars.set(sessionId, jar);
    return jar;
  }

  // Apply stored cookies to an outgoing request. When a session jar exists,
  // use it (it already includes any seeded static cookie and captured dynamic
  // cookies). Otherwise fall back to the static `apiKey.in: 'cookie'` value so
  // static cookie auth works without opting into session handling.
  private applyRequestCookies(
    requestConfig: AxiosRequestConfig,
    requestUrl: string,
    sessionId?: string,
  ): void {
    let cookieString = '';
    if (sessionId) {
      const jar = this.cookieJars.get(sessionId);
      if (jar) {
        try {
          cookieString = jar.getCookieStringSync(requestUrl);
        } catch {
          return;
        }
      } else if (this.staticCookieHeader) {
        cookieString = this.staticCookieHeader;
      }
    } else if (this.staticCookieHeader) {
      cookieString = this.staticCookieHeader;
    }

    if (cookieString) {
      const existingHeaders = requestConfig.headers as Record<string, string> | undefined;
      const merged = OpenAPIClient.mergeCookieHeader(existingHeaders?.Cookie, cookieString);
      requestConfig.headers = {
        ...existingHeaders,
        Cookie: merged,
      };
    }
  }

  // The Cookie header of the server's static `headers`, whatever its case.
  private getConfiguredCookieHeader(): string | undefined {
    const name = Object.keys(this.config.headers ?? {}).find(
      (header) => header.toLowerCase() === 'cookie',
    );
    return name ? this.config.headers?.[name] : undefined;
  }

  private static parseCookies(header: string | undefined): Map<string, string> {
    const entries = new Map<string, string>();
    for (const part of (header ?? '').split(';')) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        entries.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1));
      }
    }
    return entries;
  }

  // Merge two Cookie header strings, with `additional` (jar/static) values
  // winning for duplicate names so caller-configured cookies are preserved.
  private static mergeCookieHeader(existing: string | undefined, additional: string): string {
    const entries = new Map([
      ...OpenAPIClient.parseCookies(existing),
      ...OpenAPIClient.parseCookies(additional),
    ]);
    return [...entries].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  // Capture Set-Cookie headers from an upstream response into the session jar.
  private captureResponseCookies(
    response: AxiosResponse,
    requestUrl: string,
    sessionId: string,
  ): void {
    const setCookie = response.headers?.['set-cookie'];
    if (!setCookie) {
      return;
    }
    const jar = this.getCookieJar(sessionId);
    const headers = Array.isArray(setCookie) ? setCookie : [setCookie];
    for (const header of headers) {
      try {
        jar.setCookieSync(header, requestUrl);
      } catch {
        // skip unparseable Set-Cookie rather than failing the tool call
      }
    }
  }

  // Drop the cookie jar for a session. Called from session-end cleanup.
  clearSessionCookies(sessionId: string): void {
    this.cookieJars.delete(sessionId);
  }

  disconnect(): void {
    // No persistent connection to close for OpenAPI
    this.cookieJars.clear();
  }
}
