import type { ServerConfig } from '../types';

type ServerLike = {
  owner?: string;
};

type UserLike = {
  username?: string;
  isAdmin?: boolean;
  allowStdioInstall?: boolean;
} | null | undefined;

export const canManageServer = (server: ServerLike, user: UserLike): boolean => {
  if (!user) {
    return false;
  }

  if (user.isAdmin) {
    return true;
  }

  return Boolean(server.owner && user.username && server.owner === user.username);
};

export const canInstallStdio = (user: UserLike): boolean =>
  Boolean(user?.isAdmin || user?.allowStdioInstall);

// Mirror the backend's getPrivilegedServerConfigError; parity is covered by tests.
export const getServerConfigPermissionError = (
  config: ServerConfig,
  userOrIsAdmin?: boolean | UserLike,
): string | null => {
  const isAdmin =
    typeof userOrIsAdmin === 'boolean' ? userOrIsAdmin : userOrIsAdmin?.isAdmin === true;
  const allowStdioInstall =
    typeof userOrIsAdmin === 'boolean' ? false : userOrIsAdmin?.allowStdioInstall === true;

  if (isAdmin) return null;
  if (config.oauth?.authorizationRelay) return 'server.oauth.relayRequiresAdmin';
  if (config.oauth?.allowInsecureTokenEndpoint === true) {
    return 'server.httpOAuthRequiresAdmin';
  }
  if (
    config.passthroughHeaders?.length ||
    config.openapi?.passthroughHeaders?.length ||
    config.graphql?.passthroughHeaders?.length
  ) {
    return 'server.passthroughHeadersRequiresAdmin';
  }
  if (config.graphql?.schemaPath || config.graphql?.operations?.some((op) => op.path)) {
    return 'server.graphqlLocalFilesRequireAdmin';
  }
  if (config.staging?.shared === true) {
    return 'server.stagingSharedRequiresAdmin';
  }
  if (
    config.type === 'stdio' ||
    Boolean(config.staging) ||
    config.command ||
    (Array.isArray(config.args) && config.args.length > 0) ||
    (!config.url &&
      !config.openapi?.url &&
      !config.openapi?.schema &&
      !config.graphql &&
      config.type !== 'route' &&
      !config.route)
  ) {
    if (allowStdioInstall) return null;
    return 'server.localExecutionRequiresAdmin';
  }
  return null;
};
