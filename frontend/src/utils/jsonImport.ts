import type { ServerConfig, ServerRouteConfig } from '../types';
import { normalizeTags, SERVER_TAG_MAX_LENGTH } from './serverTags';

export interface ImportJsonFormat {
  mcpServers: Record<string, ServerConfig>;
}

export interface NormalizedServer {
  name: string;
  config: Partial<ServerConfig>;
}

export interface ImportIssue {
  name: string;
  message: string;
}

export interface NormalizeResult {
  servers: NormalizedServer[];
  issues: ImportIssue[];
}

// Remote transport types that require a `url`.
const REMOTE_TYPES = ['sse', 'streamable-http'];

// Keys that mcphub understands on a server config. Anything else is either a
// typo or copied from another tool's schema (e.g. an `auth` block), and would
// otherwise be silently dropped during import — leaving the user confused when
// the imported server does not behave as their JSON suggested.
const KNOWN_KEYS = new Set<keyof ServerConfig | string>([
  'type',
  'url',
  'command',
  'args',
  'env',
  'headers',
  'options',
  'openapi',
  'graphql',
  'route',
  'oauth',
  'description',
  'enabled',
  'visibility',
  'keepAliveInterval',
  'enableKeepAlive',
  'proxySkills',
  'protocolNegotiation',
  'perSessionClient',
  'startOnDemand',
  'idleTimeoutMs',
  'tools',
  'prompts',
  'resources',
  'passthroughHeaders',
  'proxy',
  'tags',
  'repositoryUrl',
  'documentationUrl',
]);

// Known keys that do not depend on the transport. They are accepted above, so
// they must also reach the created server instead of being dropped here; the
// server-side create validation still decides whether each value is allowed.
const SHARED_KEYS = [
  'description',
  'options',
  'enabled',
  'visibility',
  'keepAliveInterval',
  'enableKeepAlive',
  'perSessionClient',
  'startOnDemand',
  'idleTimeoutMs',
  'tools',
  'prompts',
  'resources',
  'passthroughHeaders',
  'proxy',
] as const satisfies readonly (keyof ServerConfig)[];

/**
 * Normalize imported server configs and collect human-readable issues.
 *
 * Previous behaviour silently coerced any unrecognized `type` (or a missing
 * `type` on a remote server) into a `stdio` server, and dropped fields such as
 * `oauth`. That produced opaque "Failed to import servers" errors downstream.
 * We now validate up-front and name the exact server/field at fault.
 */
export const normalizeImportedServers = (parsed: ImportJsonFormat): NormalizeResult => {
  const servers: NormalizedServer[] = [];
  const issues: ImportIssue[] = [];

  for (const [name, rawConfig] of Object.entries(parsed.mcpServers)) {
    const config = (rawConfig ?? {}) as ServerConfig & Record<string, unknown>;
    const normalizedConfig: Partial<ServerConfig> = {};

    // Surface unknown top-level keys (e.g. the `auth` block some tools use).
    const unknownKeys = Object.keys(config).filter((key) => !KNOWN_KEYS.has(key));
    if (unknownKeys.length > 0) {
      issues.push({
        name,
        message: `unknown field(s) "${unknownKeys.join('", "')}" — not part of the mcphub server schema. For OAuth, use an "oauth" object (e.g. {"scopes":["email"]}).`,
      });
      continue;
    }

    const isStdio =
      config.type === 'stdio' ||
      (config.type === undefined && Boolean(config.command) && !config.route);
    if (config.proxySkills !== undefined) {
      if (
        typeof config.proxySkills !== 'boolean' ||
        (config.type !== 'streamable-http' && !isStdio)
      ) {
        issues.push({
          name,
          message: 'proxySkills must be a boolean on a streamable-http or stdio server.',
        });
        continue;
      }
      normalizedConfig.proxySkills = config.proxySkills;
    }
    if (config.protocolNegotiation !== undefined) {
      if (
        !['auto', 'legacy'].includes(config.protocolNegotiation) ||
        (config.protocolNegotiation === 'auto' &&
          config.type !== 'streamable-http' &&
          !isStdio)
      ) {
        issues.push({
          name,
          message:
            'protocolNegotiation must be auto or legacy; auto requires streamable-http or stdio.',
        });
        continue;
      }
      normalizedConfig.protocolNegotiation = config.protocolNegotiation;
    }
    if (config.type === 'route' || (config.type === undefined && config.route)) {
      const { primary, members } = (config.route ?? {}) as Partial<ServerRouteConfig>;
      const targets =
        members && typeof members === 'object' && !Array.isArray(members)
          ? Object.values(members)
          : [];
      if (
        typeof primary !== 'string' ||
        targets.length === 0 ||
        !targets.every((target) => typeof target === 'string' && target.trim())
      ) {
        issues.push({
          name,
          message: `"route" servers require a "route" object with a "primary" server name and "members" that map route keys to server names.`,
        });
        continue;
      }
      normalizedConfig.type = 'route';
      normalizedConfig.route = config.route;
    } else if (config.type === 'sse' || config.type === 'streamable-http') {
      normalizedConfig.type = config.type;
      normalizedConfig.url = config.url;
      if (config.headers) {
        normalizedConfig.headers = config.headers;
      }
      if (config.oauth) {
        normalizedConfig.oauth = config.oauth;
      }
      if (!config.url) {
        issues.push({
          name,
          message: `"${config.type}" servers require a "url" field.`,
        });
        continue;
      }
    } else if (config.type === 'openapi') {
      normalizedConfig.type = 'openapi';
      normalizedConfig.openapi = config.openapi;
      if (config.headers) {
        normalizedConfig.headers = config.headers;
      }
    } else if (config.type === 'graphql') {
      normalizedConfig.type = 'graphql';
      normalizedConfig.graphql = config.graphql;
      if (config.headers) {
        normalizedConfig.headers = config.headers;
      }
      if (!config.url) {
        issues.push({
          name,
          message: `"graphql" servers require a "url" field for the endpoint.`,
        });
        continue;
      }
      normalizedConfig.url = config.url;
    } else if (config.type === undefined || config.type === 'stdio') {
      // A url without a recognized remote type is a common mistake (e.g.
      // "type":"http"). Only treat as stdio when there is no url.
      if (config.url && !config.command) {
        issues.push({
          name,
          message: `has a "url" but type "${config.type ?? 'stdio'}". Use "streamable-http" or "sse" for remote servers.`,
        });
        continue;
      }
      normalizedConfig.type = 'stdio';
      normalizedConfig.command = config.command;
      normalizedConfig.args = config.args || [];
      if (config.env) {
        normalizedConfig.env = config.env;
      }
      if (!config.command) {
        issues.push({
          name,
          message: `stdio servers require a "command" field.`,
        });
        continue;
      }
    } else {
      // Unknown/unsupported type such as "http".
      const suggestion = REMOTE_TYPES.includes(String(config.type))
        ? ''
        : ` Did you mean "streamable-http"? Supported types: stdio, sse, streamable-http, openapi, graphql, route.`;
      issues.push({
        name,
        message: `unsupported type "${config.type}".${suggestion}`,
      });
      continue;
    }

    for (const key of SHARED_KEYS) {
      if (config[key] !== undefined) {
        (normalizedConfig as Record<string, unknown>)[key] = config[key];
      }
    }

    if (config.tags !== undefined) {
      if (!Array.isArray(config.tags) || !config.tags.every((tag) => typeof tag === 'string')) {
        issues.push({ name, message: `"tags" must be an array of strings.` });
        continue;
      }
      const tags = normalizeTags(config.tags);
      const tooLong = tags.find((tag) => tag.length > SERVER_TAG_MAX_LENGTH);
      if (tooLong) {
        issues.push({
          name,
          message: `tag "${tooLong}" is longer than ${SERVER_TAG_MAX_LENGTH} characters.`,
        });
        continue;
      }
      if (tags.length > 0) {
        normalizedConfig.tags = tags;
      }
    }

    if (normalizedConfig.tools && typeof normalizedConfig.tools === 'object') {
      let toolTagError: string | undefined;
      const sanitizedTools: NonNullable<ServerConfig['tools']> = {};
      for (const [toolName, toolConfig] of Object.entries(normalizedConfig.tools)) {
        if (!toolConfig || typeof toolConfig !== 'object' || Array.isArray(toolConfig)) {
          sanitizedTools[toolName] = toolConfig;
          continue;
        }
        const rawToolTags: unknown = (toolConfig as { tags?: unknown }).tags;
        if (rawToolTags === undefined) {
          sanitizedTools[toolName] = toolConfig;
          continue;
        }
        if (!Array.isArray(rawToolTags) || !rawToolTags.every((tag) => typeof tag === 'string')) {
          toolTagError = `"tools.${toolName}.tags" must be an array of strings.`;
          break;
        }
        const toolTags = normalizeTags(rawToolTags);
        const tooLong = toolTags.find((tag) => tag.length > SERVER_TAG_MAX_LENGTH);
        if (tooLong) {
          toolTagError = `tool "${toolName}" tag "${tooLong}" is longer than ${SERVER_TAG_MAX_LENGTH} characters.`;
          break;
        }
        const { tags: _ignored, ...restToolConfig } = toolConfig;
        sanitizedTools[toolName] =
          toolTags.length > 0 ? { ...restToolConfig, tags: toolTags } : restToolConfig;
      }
      if (toolTagError) {
        issues.push({ name, message: toolTagError });
        continue;
      }
      normalizedConfig.tools = sanitizedTools;
    }

    for (const field of ['repositoryUrl', 'documentationUrl'] as const) {
      const value = config[field];
      if (value === undefined) {
        continue;
      }
      if (typeof value !== 'string') {
        issues.push({ name, message: `"${field}" must be a string URL.` });
        continue;
      }
      const trimmed = value.trim();
      if (!trimmed) {
        continue;
      }
      normalizedConfig[field] = trimmed;
    }

    servers.push({ name, config: normalizedConfig });
  }

  return { servers, issues };
};
