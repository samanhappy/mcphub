import { randomBytes, scryptSync } from 'node:crypto';
import {
  hasPersonalOAuth,
  resolvePersonalOAuth,
  personalOAuthContexts,
  withPersonalOAuthLock,
} from './personalOAuthService.js';
import { getServerDao } from '../dao/DaoFactory.js';
import {
  authorizeRequestScopedAccess,
  findRequestScopedStrategy,
  isRequestScopedTarget,
  type RequestScopedCredential,
  type RequestScopedGrantSet,
  type RequestScopedOperation,
} from './requestScopedRuntime.js';
import { credentialBindingEvents, resolveCredentialBinding } from './credentialBindingService.js';
import { authorizationService, type RequestPrincipal } from './authorizationService.js';
import { CredentialBindingError, hasPersonalAuthentication } from '../utils/credentialTemplate.js';
import { expandServerConfig } from './serverConfigEnvironment.js';
import { setLongTimeout } from '../utils/longTimeout.js';
import type { CapabilityScope } from './capabilitySnapshotService.js';
import type { ServerConfig, ServerInfo, Tool } from '../types/index.js';

interface RuntimeEntry {
  serverName: string;
  username: string;
  revision: string;
  promise: Promise<ServerInfo>;
  valid: boolean;
  info?: ServerInfo;
  active: number;
  timer?: NodeJS.Timeout;
}

const MAX_IDLE_CATALOGS = 256;
const catalogSalt = randomBytes(32);
// Resolved configurations can contain secrets. This process-local salt never leaves memory.
const catalogFingerprint = (revision: string, config: ServerConfig) =>
  scryptSync(JSON.stringify([revision, config]), catalogSalt, 32, { N: 2048 }).toString('hex');

/** Reuses children across MCP sessions, but never across authenticated principals. */
export class PrincipalRuntimeService {
  private readonly entries = new Map<string, RuntimeEntry>();
  private readonly idleCatalogs = new Map<string, { fingerprint: string; info: ServerInfo }>();
  private readonly toolCatalogs = new Map<
    string,
    { serverName: string; username: string; tools: Tool[] }
  >();

  peekTools(serverName: string, username: string): Tool[] | undefined {
    const entry = this.entries.get(JSON.stringify([serverName, username]));
    return entry?.valid && entry.info
      ? entry.info.tools
      : this.toolCatalogs.get(JSON.stringify([serverName, username]))?.tools;
  }

  constructor(
    private readonly connect: (
      name: string,
      config: ServerConfig,
      scope?: CapabilityScope,
      credential?: RequestScopedCredential,
    ) => Promise<ServerInfo>,
    private readonly close: (info: ServerInfo) => void | Promise<void>,
    private readonly restoreTools?: (
      name: string,
      config: ServerConfig,
      scope: CapabilityScope,
    ) => Promise<ServerInfo | undefined>,
  ) {
    credentialBindingEvents.on('invalidate', (filter) => this.invalidate(filter));
  }

  invalidate(filter: { serverName?: string; username?: string } = {}): void {
    for (const [key, { info }] of this.idleCatalogs) {
      if (filter.serverName !== undefined && info.name !== filter.serverName) continue;
      if (filter.username !== undefined && info.principalUsername !== filter.username) continue;
      this.idleCatalogs.delete(key);
    }
    for (const [key, catalog] of this.toolCatalogs) {
      if (filter.serverName !== undefined && catalog.serverName !== filter.serverName) continue;
      if (filter.username !== undefined && catalog.username !== filter.username) continue;
      this.toolCatalogs.delete(key);
    }
    for (const [key, entry] of this.entries) {
      if (filter.serverName !== undefined && entry.serverName !== filter.serverName) continue;
      if (filter.username !== undefined && entry.username !== filter.username) continue;
      entry.valid = false;
      clearTimeout(entry.timer);
      this.entries.delete(key);
      void entry.promise.then((info) => this.close(info)).catch(() => undefined);
    }
  }

  /** Connects a request-scoped server with a credential minted for this request alone. */
  async acquireRequestScoped(
    serverName: string,
    principal: RequestPrincipal,
    grants: RequestScopedGrantSet | undefined,
    signal: AbortSignal | undefined,
    operation: RequestScopedOperation = 'tool',
  ): Promise<{ info: ServerInfo; release: () => void | Promise<void> }> {
    const definition = await getServerDao().findById(serverName);
    if (
      !definition ||
      definition.enabled === false ||
      hasPersonalAuthentication(definition) ||
      !(await authorizationService.canAccessServer('server.invoke', definition, principal))
    ) {
      throw new CredentialBindingError('Request-scoped access denied');
    }

    const definitionSnapshot = JSON.stringify(definition);
    const expandedDefinition = await expandServerConfig(definition);
    const rawTarget = isRequestScopedTarget(definition);
    const expandedStrategy = findRequestScopedStrategy(expandedDefinition);
    const rawStrategy = findRequestScopedStrategy(definition);
    if (
      expandedDefinition.type !== 'streamable-http' ||
      !expandedDefinition.url ||
      hasPersonalAuthentication(expandedDefinition) ||
      !expandedStrategy ||
      (rawTarget && rawStrategy?.id !== expandedStrategy.id)
    ) {
      throw new CredentialBindingError('Request-scoped access denied');
    }

    const credential = await authorizeRequestScopedAccess(
      serverName,
      expandedDefinition,
      principal,
      grants,
      signal,
      operation,
    );
    const beforeConnect = await getServerDao().findById(serverName);
    if (
      credential.signal.aborted ||
      credential.expiresAt <= Date.now() ||
      !beforeConnect ||
      beforeConnect.enabled === false ||
      JSON.stringify(beforeConnect) !== definitionSnapshot ||
      !(await authorizationService.canAccessServer('server.invoke', beforeConnect, principal))
    ) {
      throw new CredentialBindingError('Request-scoped target configuration changed');
    }
    const info = await this.connect(serverName, expandedDefinition, undefined, credential);
    try {
      const afterConnect = await getServerDao().findById(serverName);
      if (
        credential.signal.aborted ||
        credential.expiresAt <= Date.now() ||
        !afterConnect ||
        afterConnect.enabled === false ||
        JSON.stringify(afterConnect) !== definitionSnapshot ||
        !(await authorizationService.canAccessServer('server.invoke', afterConnect, principal))
      ) {
        throw new CredentialBindingError('Request-scoped target configuration changed');
      }
      return { info, release: () => this.close(info) };
    } catch (error) {
      await this.close(info);
      throw error;
    }
  }

  async acquire(
    serverName: string,
    principal: RequestPrincipal,
    mode: 'live' | 'tools' | 'dashboard' = 'live',
  ): Promise<{ info: ServerInfo; release: () => void }> {
    if (principal.credentialEligible === false)
      throw new CredentialBindingError('Personal authentication is required');
    const definition = await getServerDao().findById(serverName);
    if (
      !definition ||
      definition.enabled === false ||
      !hasPersonalAuthentication(definition) ||
      !(await authorizationService.canAccessServer('server.invoke', definition, principal))
    ) {
      throw new CredentialBindingError('Server not available');
    }
    // These snapshots only detect runtime changes in memory; they are never persisted or logged.
    const definitionSnapshot = JSON.stringify(definition);
    const key = JSON.stringify([serverName, principal.username]);
    const resolver = hasPersonalOAuth(definition) ? resolvePersonalOAuth : resolveCredentialBinding;
    if (mode !== 'live') {
      const resolved = await resolver(
        serverName,
        principal.username,
        hasPersonalOAuth(definition) ? definition : await expandServerConfig(definition),
      );
      const revision = JSON.stringify([definitionSnapshot, resolved.revision]);
      const existing = this.entries.get(key);
      const live =
        existing?.valid &&
        existing.revision === revision &&
        existing.info?.status !== 'disconnected';
      const idle = !live && mode === 'dashboard' ? this.idleCatalogs.get(key) : undefined;
      const idleMatch =
        idle && idle.fingerprint === catalogFingerprint(revision, resolved.config)
          ? idle
          : undefined;
      const cached = live
        ? undefined
        : (idleMatch?.info ??
          (await this.restoreTools?.(serverName, resolved.config, {
            username: principal.username,
            revision: resolved.revision,
          })));
      if (cached) {
        const latest = await resolver(serverName, principal.username, definition);
        const current = await getServerDao().findById(serverName);
        if (
          latest.revision !== resolved.revision ||
          JSON.stringify(current) !== definitionSnapshot ||
          (idleMatch && this.idleCatalogs.get(key) !== idleMatch)
        )
          throw new CredentialBindingError(
            'Personal credentials or server configuration changed; retry the request',
          );
        if (!idleMatch) {
          this.toolCatalogs.set(key, {
            serverName,
            username: principal.username,
            tools: cached.tools,
          });
        }
        return { info: cached, release: () => {} };
      }
    }
    const prepare = async () => {
      const resolved = await resolver(
        serverName,
        principal.username,
        hasPersonalOAuth(definition) ? definition : await expandServerConfig(definition),
      );
      const revision = JSON.stringify([definitionSnapshot, resolved.revision]);
      let entry = this.entries.get(key);
      if (entry && (entry.revision !== revision || entry.info?.status === 'disconnected')) {
        this.invalidate({ serverName, username: principal.username });
        entry = undefined;
      }
      if (!entry) {
        this.idleCatalogs.delete(key);
        const created: RuntimeEntry = {
          serverName,
          username: principal.username,
          // This context advances only after its own successful CAS writes. External
          // binding changes still differ from its version and invalidate the runtime.
          get revision() {
            return JSON.stringify([
              definitionSnapshot,
              personalOAuthContexts.get(resolved.config)?.version || resolved.revision,
            ]);
          },
          valid: true,
          active: 0,
          promise: undefined!,
        };
        this.entries.set(key, created);
        created.promise = (async () => {
          let info: ServerInfo | undefined;
          try {
            info = await this.connect(serverName, resolved.config, {
              username: principal.username,
              revision: resolved.revision,
            });
            // A rotation/deletion may have raced the initial read or async handshake.
            const verify = async () => {
              const latest = await resolver(serverName, principal.username, definition);
              const currentDefinition = await getServerDao().findById(serverName);
              if (
                !created.valid ||
                latest.revision !==
                  (personalOAuthContexts.get(resolved.config)?.version || resolved.revision) ||
                JSON.stringify(currentDefinition) !== definitionSnapshot
              ) {
                throw new CredentialBindingError(
                  'Personal credentials or server configuration changed; retry the request',
                );
              }
            };
            if (hasPersonalOAuth(definition))
              await withPersonalOAuthLock(serverName, principal.username, verify);
            else await verify();
            created.info = info;
            return info;
          } catch (error) {
            if (info) this.close(info);
            if (this.entries.get(key) === created) this.entries.delete(key);
            created.valid = false;
            throw error;
          }
        })();
        entry = created;
      }
      return entry;
    };
    const entry = hasPersonalOAuth(definition)
      ? await withPersonalOAuthLock(serverName, principal.username, prepare)
      : await prepare();
    clearTimeout(entry.timer);
    entry.active += 1;
    const held = entry;
    const release = () => {
      held.active -= 1;
      if (held.active === 0 && held.valid) {
        const idleMs =
          definition.idleTimeoutMs && definition.idleTimeoutMs > 0
            ? definition.idleTimeoutMs
            : 300_000;
        const shutDownIdle = () => {
          const info = held.info;
          this.invalidate({ serverName, username: principal.username });
          if (info?.status !== 'connected' || !info.config) return;
          const config = personalOAuthContexts.get(info.config)?.config ?? info.config;
          // Keep only dashboard metadata after closing the transport and discarding resolved credentials.
          const {
            tools,
            prompts,
            resources,
            createTime,
            version,
            serverInfoName,
            packageVersion,
            capabilityCache,
          } = info;
          this.idleCatalogs.set(key, {
            fingerprint: catalogFingerprint(held.revision, config),
            info: {
              name: serverName,
              principalUsername: principal.username,
              owner: info.owner,
              visibility: info.visibility,
              status: 'disconnected',
              error: null,
              tools,
              prompts,
              resources,
              createTime,
              version,
              serverInfoName,
              packageVersion,
              capabilityCache,
            },
          });
          if (this.idleCatalogs.size > MAX_IDLE_CATALOGS) {
            const oldest = this.idleCatalogs.keys().next().value;
            if (oldest !== undefined) this.idleCatalogs.delete(oldest);
          }
        };
        setLongTimeout(shutDownIdle, idleMs, (timer) => {
          held.timer = timer;
          timer.unref?.();
        });
      }
    };
    try {
      const info = await held.promise;
      if (!held.valid)
        throw new CredentialBindingError('Personal credentials changed; retry the request');
      return { info, release };
    } catch (error) {
      release();
      throw error;
    }
  }
}
