import { ServerConfig } from '../types/index.js';

export class ServerConfigValidationError extends Error {}

// Match createTransportFromConfig's local command branch after configuration expansion.
export const usesStdioTransport = (config: ServerConfig): boolean =>
  Boolean(
    config.command &&
      !config.url &&
      config.type !== 'openapi' &&
      config.type !== 'graphql' &&
      config.type !== 'route' &&
      config.type !== 'streamable-http',
  );

export type StdioPermissionSubject = {
  isAdmin?: boolean;
  allowStdioInstall?: boolean;
};

/**
 * Returns true when a server configuration targets local stdio execution:
 * explicit `stdio` type, `command`/`args`, or missing remote target.
 */
export const isStdioServerConfig = (config: ServerConfig): boolean =>
  Boolean(
    config.type === 'stdio' ||
      config.command ||
      (Array.isArray(config.args) && config.args.length > 0) ||
      (!config.url &&
        !config.openapi?.url &&
        !config.openapi?.schema &&
        !config.graphql &&
        config.type !== 'route' &&
        !config.route),
  );

// Reading a GraphQL document off the host filesystem is admin-only, matching
// the policy the source resolver enforces at connect time (#1657).
const usesGraphQLLocalFiles = (config: ServerConfig): boolean =>
  Boolean(
    config.graphql?.schemaPath || config.graphql?.operations?.some((operation) => operation.path),
  );

/**
 * Returns true when a server configuration uses strictly admin-only options
 * that are never granted by the per-user stdio permission.
 */
export const hasAdminOnlyServerConfig = (config: ServerConfig): boolean =>
  Boolean(
    config.staging?.shared === true ||
      Boolean(
        config.passthroughHeaders?.length ||
          config.openapi?.passthroughHeaders?.length ||
          config.graphql?.passthroughHeaders?.length,
      ) ||
      config.oauth?.allowInsecureTokenEndpoint === true ||
      Boolean(config.oauth?.authorizationRelay) ||
      usesGraphQLLocalFiles(config),
  );

export const canUserInstallStdio = (user?: StdioPermissionSubject | null): boolean =>
  Boolean(user?.isAdmin || user?.allowStdioInstall);

/**
 * A config is privileged when it can execute arbitrary host commands:
 * `stdio` servers spawn `command`/`args` locally as the MCPHub process, and
 * any config without a remote target (url or OpenAPI definition) is treated
 * as stdio-shaped. HTTP OAuth token exceptions, caller header forwarding,
 * and file staging are also privileged.
 */
export const isPrivilegedServerConfig = (config: ServerConfig): boolean => {
  return Boolean(
    isStdioServerConfig(config) ||
      Boolean(config.staging) ||
      hasAdminOnlyServerConfig(config),
  );
};

/**
 * Returns a denial message when `user` is not permitted to create/modify/import
 * `config`, or `null` when allowed.
 *
 * Admins may manage any config. Non-admins with `allowStdioInstall` may manage
 * their own stdio servers (including private non-shared staging adapters), while
 * OAuth relay, HTTP OAuth token exceptions, caller header forwarding, and shared
 * file staging remain strictly admin-only.
 */
export const getPrivilegedServerConfigError = (
  config: ServerConfig,
  user?: StdioPermissionSubject | null,
  action: 'manage' | 'import' = 'manage',
): string | null => {
  if (user?.isAdmin === true) {
    return null;
  }

  const verb = action === 'import' ? 'import' : 'create or modify';
  if (config.oauth?.authorizationRelay) {
    return `Only admins can ${verb} servers using an OAuth authorization relay`;
  }
  if (config.oauth?.allowInsecureTokenEndpoint === true) {
    return `Only admins can ${verb} servers allowing HTTP OAuth token endpoints`;
  }
  if (
    config.passthroughHeaders?.length ||
    config.openapi?.passthroughHeaders?.length ||
    config.graphql?.passthroughHeaders?.length
  ) {
    return `Only admins can ${verb} servers forwarding caller headers`;
  }
  if (usesGraphQLLocalFiles(config)) {
    return `Only admins can ${verb} servers reading GraphQL documents from local files`;
  }
  if (config.staging?.shared === true) {
    return action === 'import'
      ? 'Only admins can import servers with shared file staging'
      : 'Only admins can change shared file staging';
  }

  if (isStdioServerConfig(config) || Boolean(config.staging)) {
    if (user?.allowStdioInstall === true) {
      return null;
    }
    return action === 'import'
      ? 'Only admins can import stdio-based server configurations'
      : 'Only admins can create or modify stdio-based servers';
  }

  return null;
};
