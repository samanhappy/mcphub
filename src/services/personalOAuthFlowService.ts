import { LegacyMcpClient } from '../clients/legacyMcpClient.js';
import { credentialBindingEvents } from './credentialBindingService.js';
import { PersonalOAuthContext, hasUsablePersonalOAuthGrant } from './personalOAuthService.js';
import { withOAuthPendingAuthLock } from './replicaLock.js';
import { createTransportFromConfig } from './mcpService.js';
import type { ServerConfigWithName } from '../dao/ServerDao.js';
import type { PendingPersonalOAuthContinuation } from '../types/index.js';

export const buildPersonalOAuthAuthorizationUrl = (
  serverName: string,
  context: PersonalOAuthContext,
): string | undefined => {
  let authorizationUrl = context.pendingAuthorizationUrl;
  if (authorizationUrl && context.config.oauth.authorizationRelay) {
    const callback = new URL(authorizationUrl).searchParams.get('redirect_uri');
    if (!callback) throw new Error('Missing authorization callback');
    const relay = new URL(`relay/${encodeURIComponent(serverName)}`, callback);
    relay.searchParams.set('state', context.config.oauth.pendingAuthorization!.state!);
    authorizationUrl = relay.toString();
  }
  return authorizationUrl;
};

export interface StartPersonalOAuthFlowOptions {
  /**
   * When true, preserve an existing valid/refreshable personal grant and return
   * `alreadyConnected: true` without clearing tokens or starting a new upstream flow.
   */
  preserveUsableGrant?: boolean;
  browserNonceHash?: string;
  /** Optional MCPHub client OAuth continuation bound to the new pending state. */
  clientContinuation?: PendingPersonalOAuthContinuation;
}

export interface StartPersonalOAuthFlowResult {
  context: PersonalOAuthContext;
  authorizationUrl?: string;
  alreadyConnected: boolean;
}

export const startPersonalOAuthFlow = async (
  definition: ServerConfigWithName,
  username: string,
  options: StartPersonalOAuthFlowOptions = {},
): Promise<StartPersonalOAuthFlowResult> =>
  withOAuthPendingAuthLock(definition.name, username, async () => {
    const context = await PersonalOAuthContext.load(definition.name, username, definition);
    if (options.preserveUsableGrant && hasUsablePersonalOAuthGrant(context)) {
      return {
        context,
        authorizationUrl: undefined,
        alreadyConnected: true,
      };
    }

    const config = context.config;
    const { MCPHubOAuthProvider, OAuthAuthorizationRequiredError, OAuthDiscoveryUnavailableError } =
      await import('./mcpOAuthProvider.js');
    const provider = await MCPHubOAuthProvider.create(definition.name, config, {
      clientContinuation: options.clientContinuation,
    });
    const previousState = config.oauth.pendingAuthorization?.state;
    if (config.type === 'openapi') {
      await provider.startOpenApiAuthorization();
    } else {
      try {
        await provider.startMcpAuthorization();
      } catch (discoveryError) {
        if (discoveryError instanceof OAuthDiscoveryUnavailableError) {
          // Some upstreams only advertise their metadata URL in a 401 challenge.
          const transport = await createTransportFromConfig(
            definition.name,
            config,
            undefined,
            provider,
          );
          const client = new LegacyMcpClient({ name: 'mcphub-personal-oauth', version: '1.0.0' });
          try {
            await client.connect(transport);
          } catch (challengeError) {
            if (!(challengeError instanceof OAuthAuthorizationRequiredError)) throw challengeError;
          } finally {
            await client.close().catch(() => undefined);
            await transport.close().catch(() => undefined);
          }
        } else if (!(discoveryError instanceof OAuthAuthorizationRequiredError)) {
          throw discoveryError;
        }
      }
    }

    const pending = context.config.oauth.pendingAuthorization;
    if (!pending?.authorizationUrl || !pending.state || pending.state === previousState) {
      throw new Error('Authorization discovery failed');
    }

    if (options.browserNonceHash) {
      await context.mutate(({ oauth }) => {
        oauth.pendingAuthorization!.browserNonceHash = options.browserNonceHash;
      });
    }
    return {
      context,
      authorizationUrl: buildPersonalOAuthAuthorizationUrl(definition.name, context),
      alreadyConnected: false,
    };
  });

export const finishPersonalOAuthExchange = async (
  context: PersonalOAuthContext,
  code: string,
  iss?: string,
): Promise<void> => {
  const config = context.config;
  try {
    if (config.type === 'openapi') {
      const { MCPHubOAuthProvider } = await import('./mcpOAuthProvider.js');
      const provider = await MCPHubOAuthProvider.create(context.serverName, config);
      await provider.finishOpenApiAuthorization(code, iss);
    } else {
      const transport = await createTransportFromConfig(context.serverName, config);
      try {
        if (!('finishAuth' in transport)) throw new Error('OAuth transport required');
        await (
          transport as { finishAuth: (code: string, iss?: string) => Promise<void> }
        ).finishAuth(code, iss);
      } finally {
        await transport.close().catch(() => undefined);
      }
    }
  } catch (error) {
    await context.clearPendingAuthorizationIfCurrentRevision().catch(() => false);
    throw error;
  }
  credentialBindingEvents.emit('invalidate', {
    serverName: context.serverName,
    username: context.username,
  });
};
