import {
  isApprovalGrantValid,
  rememberApproval,
  resolveConsentScopes,
} from './oauthApprovalService.js';
import { getUserSessionVersion, resolveUserSession } from '../utils/userSession.js';
import OAuth2Server from '@node-oauth/oauth2-server';
import { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { getSystemConfigDao } from '../dao/index.js';
import { findUserByUsername, verifyPassword } from '../models/User.js';
import {
  findOAuthClientById,
  saveAuthorizationCode,
  getAuthorizationCode,
  revokeAuthorizationCode,
  saveToken,
  getToken,
  getRefreshTokenRecord,
  handleRefreshTokenReuse,
  rotateRefreshToken,
  isTokenFamilyCompromised,
  revokeTokenFamily,
} from '../models/OAuth.js';
import crypto from 'crypto';
import {
  isConfidentialOAuthClient,
  oauthAccessTokenMatches,
  oauthClientSecretMatches,
  oauthRefreshTokenMatches,
} from '../utils/oauthCredentialHash.js';
import { cloneDefaultOAuthServerConfig } from '../constants/oauthServerDefaults.js';
import { findOAuthClientIncludingCimd, resolveCimdClient } from './cimdClientService.js';
import { logger } from '../utils/logger.js';
import { normalizeResourceUri } from '../utils/resourceUri.js';
import type { SystemConfig } from '../types/index.js';
import { resolveInstallBaseUrl } from '../utils/installBaseUrl.js';
import { stripTrailingSlashes } from '../utils/basePath.js';
import { JWT_BEARER_GRANT_TYPE } from './jwtBearerConfig.js';
import {
  AUTHORIZATION_SERVER_ISSUER_PROPERTY,
  getJwtBearerGrantType,
} from './jwtBearerGrantService.js';

const { Request, Response } = OAuth2Server;

// OAuth2Server model implementation
const oauthModel: OAuth2Server.AuthorizationCodeModel & OAuth2Server.RefreshTokenModel = {
  /**
   * Get client by client ID
   *
   * Confidential clients (a secret is registered) MUST always present their
   * secret, even when the global requireClientSecret toggle is off — that
   * toggle only permits secret-less PUBLIC clients (GHSA-3m7m).
   *
   * `clientSecret === null` is the library's authorization-endpoint lookup,
   * where no client authentication happens; see the check below.
   */
  getClient: async (clientId: string, clientSecret?: string | null) => {
    let client = await findOAuthClientById(clientId);

    // CIMD fallback: URL-shaped client_ids resolve to public clients via their
    // metadata document (opt-in). They never carry a secret, so the strict
    // secret check below is a no-op for them.
    if (!client) {
      const cimdClient = await resolveCimdClient(clientId);
      if (cimdClient) {
        client = {
          clientId: cimdClient.clientId,
          name: cimdClient.name,
          redirectUris: cimdClient.redirectUris,
          grants: cimdClient.grants,
          metadata: cimdClient.metadata,
        };
      }
    }

    if (!client) {
      return false;
    }

    // If the registered client has a secret, it must be presented and match.
    //
    // Exception: the authorization endpoint identifies the client only by
    // client_id + redirect_uri and never receives the secret, so
    // @node-oauth/oauth2-server's AuthorizeHandler calls getClient(clientId, null).
    // Requiring the secret there rejected every confidential client at consent.
    // The token endpoint never passes null (credentials are a string or
    // undefined), so the secret is still enforced wherever it is presented.
    if (isConfidentialOAuthClient(client) && clientSecret !== null) {
      if (!clientSecret || !oauthClientSecretMatches(client, clientSecret)) {
        return false;
      }
    }

    return {
      id: client.clientId,
      clientId: client.clientId,
      isConfidential: isConfidentialOAuthClient(client),
      redirectUris: client.redirectUris,
      grants: client.grants,
    };
  },

  /**
   * Save authorization code
   *
   * Public clients (no registered secret) MUST use PKCE with the S256 method:
   * without this, an intercepted code could be redeemed by anyone (GHSA-3m7m).
   */
  saveAuthorizationCode: async (
    code: OAuth2Server.AuthorizationCode,
    client: OAuth2Server.Client,
    user: OAuth2Server.User,
  ) => {
    if (
      !isConfidentialOAuthClient(
        client as { clientSecret?: string; clientSecretHash?: string; isConfidential?: boolean },
      )
    ) {
      if (!code.codeChallenge || code.codeChallengeMethod !== 'S256') {
        throw new OAuth2Server.InvalidRequestError(
          'PKCE with code_challenge_method=S256 is required for public clients',
        );
      }
    }

    const systemConfigDao = getSystemConfigDao();
    const systemConfig = await systemConfigDao.get();
    const oauthConfig = systemConfig?.oauthServer;
    const lifetime = oauthConfig?.authorizationCodeLifetime || 300;

    const scopeString = Array.isArray(code.scope) ? code.scope.join(' ') : code.scope;

    const currentUser = await resolveUserSession(user);
    if (!currentUser || currentUser.suspendedAt !== user.suspendedAt) {
      throw new OAuth2Server.InvalidGrantError('User session is no longer valid');
    }
    const sessionVersion = getUserSessionVersion(currentUser);

    let approvalId = user.approvalId as string | undefined;
    if (
      approvalId &&
      !(await isApprovalGrantValid(
        { ...user, username: user.username },
        client.id,
        user.approvalContext?.resource,
      ))
    ) {
      throw new OAuth2Server.InvalidGrantError('Consent has been revoked');
    }
    if (!approvalId && user.approvalContext) {
      const consentClient = await findOAuthClientIncludingCimd(client.id);
      if (!consentClient) throw new OAuth2Server.InvalidClientError('Client not found');
      approvalId = await rememberApproval(
        { ...user, username: user.username, sessionVersion },
        consentClient,
        Array.isArray(code.scope) ? code.scope : (code.scope || '').split(' ').filter(Boolean),
        oauthConfig?.approvalLifetime ?? 1209600,
      );
    }

    const authCode = await saveAuthorizationCode(
      {
        redirectUri: code.redirectUri,
        scope: scopeString,
        clientId: client.id,
        username: user.username,
        sessionVersion,
        suspendedAt: currentUser.suspendedAt,
        approvalId,
        resource: user.approvalContext?.resource || undefined,
        codeChallenge: code.codeChallenge,
        codeChallengeMethod: code.codeChallengeMethod,
      },
      lifetime,
    );

    return {
      authorizationCode: authCode,
      expiresAt: new Date(Date.now() + lifetime * 1000),
      redirectUri: code.redirectUri,
      scope: code.scope,
      client,
      user: {
        username: user.username,
      },
      codeChallenge: code.codeChallenge,
      codeChallengeMethod: code.codeChallengeMethod,
    };
  },

  /**
   * Get authorization code
   */
  getAuthorizationCode: async (authorizationCode: string) => {
    const code = await getAuthorizationCode(authorizationCode);
    const resource = normalizeResourceUri(code?.resource);
    const account = code && (await resolveUserSession(code));
    if (
      !code ||
      !resource ||
      !account ||
      account.suspendedAt !== code.suspendedAt ||
      !(await isApprovalGrantValid(code, code.clientId, resource))
    ) {
      return false;
    }

    // CIMD clients are never stored, so resolve them like at consent.
    const client = await findOAuthClientIncludingCimd(code.clientId);
    if (!client) {
      return false;
    }

    const scopeArray = code.scope ? code.scope.split(' ') : undefined;

    return {
      authorizationCode: code.code,
      expiresAt: code.expiresAt,
      redirectUri: code.redirectUri,
      scope: scopeArray,
      client: {
        id: client.clientId,
        clientId: client.clientId,
        isConfidential: isConfidentialOAuthClient(client),
        redirectUris: client.redirectUris,
        grants: client.grants,
      },
      user: {
        username: code.username,
        sessionVersion: code.sessionVersion,
        authorizationSuspension: code.suspendedAt ?? null,
        approvalId: code.approvalId,
        resource,
        familyId: code.familyId,
      },
      codeChallenge: code.codeChallenge,
      codeChallengeMethod: code.codeChallengeMethod,
    };
  },

  /**
   * Revoke authorization code
   */
  revokeAuthorizationCode: async (code: OAuth2Server.AuthorizationCode) => {
    return await revokeAuthorizationCode(code.authorizationCode);
  },

  /**
   * Save access token and refresh token
   */
  saveToken: async (
    token: OAuth2Server.Token,
    client: OAuth2Server.Client,
    user: OAuth2Server.User,
  ) => {
    const systemConfigDao = getSystemConfigDao();
    const systemConfig = await systemConfigDao.get();
    const oauthConfig = systemConfig?.oauthServer;
    const accessTokenLifetime = oauthConfig?.accessTokenLifetime || 3600;
    const refreshTokenLifetime = oauthConfig?.refreshTokenLifetime || 1209600;

    const scopeString = Array.isArray(token.scope) ? token.scope.join(' ') : token.scope;

    const account = await resolveUserSession(user);
    if (
      !account ||
      (user.authorizationSuspension !== undefined &&
        user.authorizationSuspension !== (account.suspendedAt ?? null)) ||
      !(await isApprovalGrantValid({ ...user, username: user.username }, client.id, user.resource))
    ) {
      throw new OAuth2Server.InvalidGrantError('User session is no longer valid');
    }

    const familyId =
      typeof user.familyId === 'string' && user.familyId ? user.familyId : crypto.randomUUID();
    if (await isTokenFamilyCompromised(familyId)) {
      await revokeTokenFamily(familyId);
      throw new OAuth2Server.InvalidGrantError('Authorization grant has been revoked');
    }

    const savedToken = await saveToken(
      {
        scope: scopeString,
        clientId: client.id,
        username: user.username,
        sessionVersion: user.sessionVersion,
        approvalId: user.approvalId,
        resource: user.resource,
        familyId,
      },
      accessTokenLifetime,
      refreshTokenLifetime,
    );

    if (await isTokenFamilyCompromised(familyId)) {
      await revokeTokenFamily(familyId);
      throw new OAuth2Server.InvalidGrantError('Authorization grant has been revoked');
    }

    const scopeArray = savedToken.scope ? savedToken.scope.split(' ') : undefined;

    return {
      accessToken: savedToken.accessToken,
      accessTokenExpiresAt: savedToken.accessTokenExpiresAt,
      refreshToken: savedToken.refreshToken,
      refreshTokenExpiresAt: savedToken.refreshTokenExpiresAt,
      scope: scopeArray,
      client,
      user: {
        username: user.username,
      },
    };
  },

  /**
   * Get access token
   */
  getAccessToken: async (accessToken: string) => {
    const token = await getToken(accessToken);
    if (!token || !oauthAccessTokenMatches(token, accessToken)) {
      return false;
    }

    const client = await findOAuthClientIncludingCimd(token.clientId);
    if (!client) {
      return false;
    }

    const scopeArray = token.scope ? token.scope.split(' ') : undefined;

    return {
      accessToken,
      accessTokenExpiresAt: token.accessTokenExpiresAt,
      scope: scopeArray,
      client: {
        id: client.clientId,
        clientId: client.clientId,
        isConfidential: isConfidentialOAuthClient(client),
        redirectUris: client.redirectUris,
        grants: client.grants,
      },
      user: {
        username: token.username,
        sessionVersion: token.sessionVersion,
        approvalId: token.approvalId,
        resource: token.resource,
      },
    };
  },

  /**
   * Get refresh token
   */
  getRefreshToken: async (refreshToken: string) => {
    const token =
      typeof getRefreshTokenRecord === 'function'
        ? await getRefreshTokenRecord(refreshToken)
        : await getToken(refreshToken);
    if (!token || !oauthRefreshTokenMatches(token, refreshToken)) {
      return false;
    }

    // Rotated-out refresh token presented again (RFC 9700 §4.14)
    if (token.rotatedAt) {
      await handleRefreshTokenReuse(token, refreshToken);
      return false;
    }

    if (token.refreshTokenExpiresAt && token.refreshTokenExpiresAt < new Date()) {
      return false;
    }

    const resource = normalizeResourceUri(token.resource);
    if (!resource) {
      return false;
    }

    if (
      !(await resolveUserSession(token)) ||
      !(await isApprovalGrantValid(token, token.clientId, resource))
    ) {
      return false;
    }

    const client = await findOAuthClientIncludingCimd(token.clientId);
    if (!client) {
      return false;
    }

    const scopeArray = token.scope ? token.scope.split(' ') : undefined;

    return {
      refreshToken,
      refreshTokenExpiresAt: token.refreshTokenExpiresAt!,
      scope: scopeArray,
      client: {
        id: client.clientId,
        clientId: client.clientId,
        isConfidential: isConfidentialOAuthClient(client),
        redirectUris: client.redirectUris,
        grants: client.grants,
      },
      user: {
        username: token.username,
        sessionVersion: token.sessionVersion,
        approvalId: token.approvalId,
        resource,
        familyId: token.familyId ?? crypto.randomUUID(),
      },
    };
  },

  /**
   * Revoke token (called during refresh_token rotation)
   */
  revokeToken: async (token: OAuth2Server.Token | OAuth2Server.RefreshToken) => {
    const refreshToken = 'refreshToken' in token ? token.refreshToken : undefined;
    if (!refreshToken) {
      return true;
    }
    const familyId =
      typeof token.user?.familyId === 'string' ? token.user.familyId : undefined;
    return await rotateRefreshToken(refreshToken, familyId, {
      clientId: token.client?.id,
      username: typeof token.user?.username === 'string' ? token.user.username : undefined,
    });
  },

  /**
   * Verify scope
   */
  verifyScope: async (token: OAuth2Server.Token, scope: string | string[]) => {
    if (!token.scope) {
      return false;
    }

    const requestedScopes = Array.isArray(scope) ? scope : scope.split(' ');
    const tokenScopes = Array.isArray(token.scope)
      ? token.scope
      : (token.scope as string).split(' ');

    return requestedScopes.every((s) => tokenScopes.includes(s));
  },

  /**
   * Validate scope
   */
  validateScope: async (user: OAuth2Server.User, client: OAuth2Server.Client, scope?: string[]) => {
    const systemConfigDao = getSystemConfigDao();
    const systemConfig = await systemConfigDao.get();
    const oauthConfig = systemConfig?.oauthServer;
    const allowedScopes = oauthConfig?.allowedScopes || ['read', 'write'];

    const validScopes = resolveConsentScopes(scope?.join(' '), allowedScopes);

    return validScopes.length > 0 ? validScopes : false;
  },
};

// Create OAuth2 server instance
let oauth: OAuth2Server | null = null;

/**
 * Initialize OAuth server
 */
export const initOAuthServer = async (configuration?: SystemConfig | null): Promise<void> => {
  // Reset to ensure clean state on re-initialization
  oauth = null;

  const systemConfigDao = getSystemConfigDao();
  const systemConfig = configuration === undefined ? await systemConfigDao.get() : configuration;
  const storedConfig = systemConfig?.oauthServer;
  // Merge stored config with defaults so partial configs still inherit all default values
  const oauthConfig = { ...cloneDefaultOAuthServerConfig(), ...storedConfig };
  const requireState = oauthConfig.requireState === true;

  if (!oauthConfig.enabled) {
    logger.log('OAuth authorization server is disabled');
    return;
  }

  try {
    oauth = new OAuth2Server({
      model: oauthModel,
      accessTokenLifetime: oauthConfig.accessTokenLifetime || 3600,
      refreshTokenLifetime: oauthConfig.refreshTokenLifetime || 1209600,
      authorizationCodeLifetime: oauthConfig.authorizationCodeLifetime || 300,
      allowEmptyState: !requireState,
      allowBearerTokensInQueryString: false,
      // When requireClientSecret is false, allow PKCE without client secret.
      // The JWT bearer grant authenticates through the signed assertion, which
      // is bound to the client_id, so it never requires a client secret.
      requireClientAuthentication: oauthConfig.requireClientSecret
        ? { authorization_code: true, refresh_token: true, [JWT_BEARER_GRANT_TYPE]: false }
        : { authorization_code: false, refresh_token: false, [JWT_BEARER_GRANT_TYPE]: false },
      // Always registered; the grant refuses requests unless it is enabled in
      // the settings file or environment, which is read on every request.
      extendedGrantTypes: { [JWT_BEARER_GRANT_TYPE]: getJwtBearerGrantType() },
    });

    logger.log('OAuth authorization server initialized successfully');
  } catch (error) {
    logger.error('Failed to initialize OAuth authorization server:', error);
    oauth = null;
  }
};

/**
 * Get OAuth server instance
 */
export const getOAuthServer = (): OAuth2Server | null => {
  return oauth;
};

/**
 * Check if OAuth server is enabled
 */
export const isOAuthServerEnabled = (): boolean => {
  return oauth !== null;
};

/**
 * Authenticate user for OAuth authorization
 */
export const authenticateUser = async (
  username: string,
  password: string,
): Promise<OAuth2Server.User | null> => {
  const user = await findUserByUsername(username);
  if (!user || user.disabled) {
    return null;
  }

  const isValid = await verifyPassword(password, user.password);
  if (!isValid) {
    return null;
  }

  return {
    username: user.username,
    isAdmin: user.isAdmin,
    sessionVersion: getUserSessionVersion(user),
    suspendedAt: user.suspendedAt,
  };
};

/**
 * Generate PKCE code verifier
 */
export const generateCodeVerifier = (): string => {
  return crypto.randomBytes(32).toString('base64url');
};

/**
 * Generate PKCE code challenge from verifier
 */
export const generateCodeChallenge = (verifier: string): string => {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
};

/**
 * Test seam: the OAuth2Server model implementation. Exposed so unit tests can
 * verify per-client authentication and PKCE policy directly.
 */
export const getOAuthModel = (): typeof oauthModel => oauthModel;

/**
 * Handle OAuth authorize request
 */
export const handleAuthorizeRequest = async (
  req: ExpressRequest,
  res: ExpressResponse,
): Promise<OAuth2Server.AuthorizationCode> => {
  if (!oauth) {
    throw new Error('OAuth server not initialized');
  }

  const request = new Request(req);
  const response = new Response(res);

  return await oauth.authorize(request, response);
};

/**
 * Handle OAuth token request
 */
export const handleTokenRequest = async (
  req: ExpressRequest,
  res: ExpressResponse,
): Promise<OAuth2Server.Token> => {
  if (!oauth) {
    throw new Error('OAuth server not initialized');
  }

  const request = new Request(req);
  const response = new Response(res);
  // Extended grants only see the library request; give the JWT bearer grant the
  // public issuer it must find in the assertion's audience. Only a configured
  // public URL counts: a Host-derived issuer would let the caller pick the
  // audience, so an assertion minted for another authorization server could be
  // replayed here.
  const systemConfig = await getSystemConfigDao().get();
  const configuredIssuer = resolveInstallBaseUrl(systemConfig);
  (request as unknown as Record<string, unknown>)[AUTHORIZATION_SERVER_ISSUER_PROPERTY] =
    configuredIssuer ? stripTrailingSlashes(configuredIssuer) : undefined;

  return await oauth.token(request, response);
};

/**
 * Handle OAuth authenticate request (validate access token)
 */
export const handleAuthenticateRequest = async (
  req: ExpressRequest,
  res: ExpressResponse,
): Promise<OAuth2Server.Token> => {
  if (!oauth) {
    throw new Error('OAuth server not initialized');
  }

  const request = new Request(req);
  const response = new Response(res);

  return await oauth.authenticate(request, response);
};
