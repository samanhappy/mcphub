import { rememberReplacedOAuthState } from './replacedOAuthStates.js';
import { ServerDaoDbImpl } from '../dao/ServerDaoDbImpl.js';
import { encryptServerOAuth } from '../utils/serverSecretEncryption.js';
import { getServerDao } from '../dao/index.js';
import { ServerConfig } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { IsNull } from 'typeorm';
import { getAppDataSource } from '../db/connection.js';
import { Server } from '../db/entities/Server.js';
import { isReplicaMode } from '../utils/replicaMode.js';

type OAuthConfig = NonNullable<ServerConfig['oauth']>;
export type ServerConfigWithOAuth = ServerConfig & { oauth: OAuthConfig };

export interface OAuthSettingsContext {
  serverConfig: ServerConfig;
  oauth: OAuthConfig;
}

/**
 * Load the latest server configuration from DAO.
 */
export const loadServerConfig = async (serverName: string): Promise<ServerConfig | undefined> => {
  const serverDao = getServerDao();
  const server = await serverDao.findById(serverName);
  if (!server) {
    return undefined;
  }
  const { name: _, ...config } = server;
  return config;
};

/**
 * Mutate OAuth configuration for a server and persist the updated settings.
 * The mutator receives the server config to allow related updates when needed.
 */
export const mutateOAuthSettings = async (
  serverName: string,
  mutator: (context: OAuthSettingsContext) => void,
): Promise<ServerConfigWithOAuth | undefined> => {
  const serverDao = getServerDao();
  const snapshot = isReplicaMode()
    ? await new ServerDaoDbImpl().findWithOAuthSnapshot(serverName)
    : undefined;
  const server = snapshot === undefined ? await serverDao.findById(serverName) : snapshot?.server;

  if (!server) {
    logger.warn(`Server ${serverName} not found while updating OAuth settings`);
    return undefined;
  }

  const { name: _, ...serverConfig } = server;

  if (!serverConfig.oauth) {
    serverConfig.oauth = {};
  }

  const context: OAuthSettingsContext = {
    serverConfig,
    oauth: serverConfig.oauth,
  };

  mutator(context);

  if (snapshot) {
    const result = await getAppDataSource().getRepository(Server).createQueryBuilder()
      .update().set({ oauth: () => ':nextOAuth' })
      .where({ name: serverName, oauth: snapshot.storedOAuth ?? IsNull() })
      .setParameter('nextOAuth', JSON.stringify(encryptServerOAuth(serverConfig.oauth))).execute();
    if (result.affected !== 1) throw new Error('OAuth configuration changed; retry with current credentials');
    return context.serverConfig as ServerConfigWithOAuth;
  }

  const updated = await serverDao.update(
    serverName,
    { oauth: serverConfig.oauth },
    { runtimeOAuth: true },
  );
  if (!updated) {
    throw new Error(`Failed to persist OAuth settings for server ${serverName}`);
  }

  return context.serverConfig as ServerConfigWithOAuth;
};

export const persistClientCredentials = async (
  serverName: string,
  credentials: {
    clientId: string;
    clientSecret?: string;
    // True only when `clientId` is the metadata document URL MCPHub published for
    // itself. Always written, so re-registering a server through dynamic client
    // registration clears a marker left by an earlier CIMD authorization.
    clientIdIsMetadataDocument?: boolean;
    scopes?: string[];
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    revocationEndpoint?: string;
  },
): Promise<ServerConfigWithOAuth | undefined> => {
  const updated = await mutateOAuthSettings(serverName, ({ oauth }) => {
    oauth.clientId = credentials.clientId;
    oauth.clientSecret = credentials.clientSecret;
    if (credentials.clientIdIsMetadataDocument) {
      oauth.clientIdIsMetadataDocument = true;
    } else {
      delete oauth.clientIdIsMetadataDocument;
    }

    // `!== undefined` (not `.length > 0`): an explicitly empty scope list is a meaningful
    // result (the upstream server uses no scopes) and must be persisted, not dropped (#1227).
    if (credentials.scopes !== undefined) {
      oauth.scopes = credentials.scopes;
    }
    if (credentials.authorizationEndpoint) {
      oauth.authorizationEndpoint = credentials.authorizationEndpoint;
    }
    if (credentials.tokenEndpoint) {
      oauth.tokenEndpoint = credentials.tokenEndpoint;
    }
    if (credentials.revocationEndpoint) {
      oauth.revocationEndpoint = credentials.revocationEndpoint;
    }
  });

  if (!updated) {
    return undefined;
  }

  logger.log(`Persisted OAuth client credentials for server: ${serverName}`);
  if (credentials.scopes !== undefined) {
    logger.log(
      `Stored OAuth scopes for ${serverName}: ${credentials.scopes.length > 0 ? credentials.scopes.join(', ') : '(none)'}`,
    );
  }

  return updated;
};

/**
 * Persist OAuth tokens and optionally replace the stored refresh token.
 */
export const persistTokens = async (
  serverName: string,
  tokens: {
    accessToken: string;
    tokenIssuer?: string;
    accessTokenExpiresAt?: number | null;
    refreshToken?: string | null;
    clearPendingAuthorization?: boolean;
  },
): Promise<ServerConfigWithOAuth | undefined> => {
  return mutateOAuthSettings(serverName, ({ oauth }) => {
    oauth.accessToken = tokens.accessToken;
    if (tokens.tokenIssuer !== undefined) oauth.tokenIssuer = tokens.tokenIssuer;
    if (tokens.accessTokenExpiresAt !== undefined) {
      if (tokens.accessTokenExpiresAt === null) delete oauth.accessTokenExpiresAt;
      else oauth.accessTokenExpiresAt = tokens.accessTokenExpiresAt;
    }

    if (tokens.refreshToken !== undefined) {
      if (tokens.refreshToken) {
        oauth.refreshToken = tokens.refreshToken;
      } else {
        delete oauth.refreshToken;
      }
    }

    if (tokens.clearPendingAuthorization && oauth.pendingAuthorization) {
      delete oauth.pendingAuthorization;
    }
  });
};

/**
 * Update or create a pending authorization record.
 */
export const updatePendingAuthorization = async (
  serverName: string,
  pending: Partial<NonNullable<OAuthConfig['pendingAuthorization']>>,
  client?: Pick<OAuthConfig, 'clientId' | 'clientSecret' | 'scopes' | 'clientIdIsMetadataDocument'>,
): Promise<ServerConfigWithOAuth | undefined> => {
  let replacedState: string | undefined;
  const updated = await mutateOAuthSettings(serverName, ({ oauth }) => {
    if (client) {
      if (client.clientId !== undefined) {
        oauth.clientId = client.clientId;
        // Written with the client ID, as in persistClientCredentials.
        if (client.clientIdIsMetadataDocument) {
          oauth.clientIdIsMetadataDocument = true;
        } else {
          delete oauth.clientIdIsMetadataDocument;
        }
      }
      if (client.clientSecret !== undefined) {
        oauth.clientSecret = client.clientSecret;
      } else {
        delete oauth.clientSecret;
      }
      if (client.scopes !== undefined) {
        oauth.scopes = client.scopes;
      }
    }
    const existing = oauth.pendingAuthorization;
    // A codeVerifier is bound to the state it was generated for. When a new
    // state replaces the previous one without a verifier of its own, drop the
    // stale verifier instead of keeping a mismatched (state, verifier) pair.
    const stateChanged =
      pending.state !== undefined && pending.state !== existing?.state;
    if (stateChanged) replacedState = existing?.state;
    const next: NonNullable<OAuthConfig['pendingAuthorization']> = {
      ...(existing || {}),
      ...pending,
      codeVerifier: pending.codeVerifier ?? (stateChanged ? undefined : existing?.codeVerifier),
    };
    if (next.codeVerifier === undefined) delete next.codeVerifier;
    if (next.clientContinuation === undefined) delete next.clientContinuation;
    // Anchor the flow TTL to the start of the flow: only refresh createdAt
    // when the state actually changes, not on verifier-only updates.
    next.createdAt =
      pending.createdAt ?? (stateChanged || !existing?.createdAt ? Date.now() : existing.createdAt);
    oauth.pendingAuthorization = next;
  });
  if (updated && replacedState) rememberReplacedOAuthState(replacedState);
  return updated;
};

/**
 * Clear cached OAuth data using shared helpers.
 */
export const clearOAuthData = async (
  serverName: string,
  scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
): Promise<ServerConfigWithOAuth | undefined> => {
  return mutateOAuthSettings(serverName, ({ oauth }) => {
    if (scope === 'tokens' || scope === 'all') {
      delete oauth.accessToken;
      delete oauth.accessTokenExpiresAt;
      delete oauth.tokenIssuer;
      delete oauth.refreshToken;
    }

    if (scope === 'client' || scope === 'all') {
      delete oauth.clientId;
      delete oauth.clientSecret;
    }

    if (scope === 'discovery' && oauth.pendingAuthorization) {
      delete oauth.pendingAuthorization.discoveryState;
      delete oauth.pendingAuthorization.issuer;
      delete oauth.pendingAuthorization.issRequired;
    }

    if (scope === 'verifier' || scope === 'all') {
      if (oauth.pendingAuthorization) {
        delete oauth.pendingAuthorization;
      }
    }
  });
};
