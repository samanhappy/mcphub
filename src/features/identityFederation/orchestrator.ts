import { createRemoteJWKSet } from 'jose';
import type { ServerConfig } from '../../types/index.js';
import logger from '../../utils/logger.js';
import { resolveSecretRef } from './secretResolver.js';
import type { EeFederationStore } from './store.js';
import {
  FederationPolicyError,
  type FederationAuditContext,
  type FederationProtocol,
  type FederationProviderPolicy,
  type FederationTargetPolicy,
} from './types.js';

const DEFAULT_EXCHANGE_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface ResolvedTargetContext {
  provider: FederationProviderPolicy;
  target: FederationTargetPolicy;
  clientSecret: string;
  jwks: ReturnType<typeof createRemoteJWKSet>;
}

export interface EeFederationOrchestratorOptions {
  store: EeFederationStore;
  enabled?: () => boolean;
  env?: NodeJS.ProcessEnv;
  exchangeTimeoutMs?: number;
}

/**
 * Shared opt-in orchestration layer for Enterprise Identity Federation.
 *
 * Holds the in-memory policy snapshot (reloaded from `EeFederationStore`),
 * resolves validated `env:MCPHUB_EE_FED_*` secrets on demand without caching
 * raw credentials in persisted state, enforces fail-closed target URL pinning
 * and deadline clamping, and provides structured non-sensitive audit logging.
 */
export class EeFederationOrchestrator {
  private readonly store: EeFederationStore;
  private readonly isGloballyEnabled: () => boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly exchangeTimeoutMs: number;
  private readonly lifetime = new AbortController();
  private readonly unregisterCallbacks: Array<() => void> = [];
  private readonly jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

  private providersById = new Map<string, FederationProviderPolicy>();
  private targetsByServerId = new Map<string, FederationTargetPolicy>();
  private closed = false;

  constructor(options: EeFederationOrchestratorOptions) {
    this.store = options.store;
    this.isGloballyEnabled = options.enabled ?? (() => true);
    this.env = options.env ?? process.env;
    this.exchangeTimeoutMs = options.exchangeTimeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS;
  }

  get signal(): AbortSignal {
    return this.lifetime.signal;
  }

  isEnabled(): boolean {
    return !this.closed && this.isGloballyEnabled();
  }

  /** Registers an idempotent teardown callback (e.g. SPI strategy unregistration). */
  trackUnregister(fn: () => void): void {
    this.unregisterCallbacks.push(fn);
  }

  /** Reloads providers and targets atomically from the backing store. */
  async reload(): Promise<void> {
    if (this.closed) {
      return;
    }
    const snapshot = await this.store.loadSnapshot();
    const nextProviders = new Map<string, FederationProviderPolicy>();
    const activeJwksUris = new Set<string>();
    for (const provider of snapshot.providers) {
      nextProviders.set(provider.id, provider);
      activeJwksUris.add(provider.jwksUri);
    }
    const nextTargets = new Map<string, FederationTargetPolicy>();
    for (const target of snapshot.targets) {
      nextTargets.set(target.serverId, target);
    }
    this.providersById = nextProviders;
    this.targetsByServerId = nextTargets;
    for (const uri of this.jwksCache.keys()) {
      if (!activeJwksUris.has(uri)) {
        this.jwksCache.delete(uri);
      }
    }
  }

  getProvider(providerId: string): FederationProviderPolicy | undefined {
    return this.providersById.get(providerId);
  }

  getTarget(serverId: string): FederationTargetPolicy | undefined {
    return this.targetsByServerId.get(serverId);
  }

  /**
   * Lists enabled providers matching a specific protocol. Used by protocol
   * strategies during inbound `grantFromToken` matching.
   */
  getEnabledProvidersByProtocol(protocol: FederationProtocol): FederationProviderPolicy[] {
    if (!this.isEnabled()) {
      return [];
    }
    const result: FederationProviderPolicy[] = [];
    for (const provider of this.providersById.values()) {
      if (provider.enabled && provider.protocol === protocol) {
        result.push(provider);
      }
    }
    return result;
  }

  /**
   * Whether `config` is enrolled under a target whose provider speaks `protocol`.
   *
   * Note: returns true even when the target or provider is temporarily disabled
   * so the enrolled server NEVER falls back to an unauthenticated shared
   * connection; `resolveTargetContext` then fails closed on `enabled === false`.
   */
  isTargetForProtocol(config: ServerConfig, protocol: FederationProtocol): boolean {
    if (!config.id) {
      return false;
    }
    const target = this.targetsByServerId.get(config.id);
    if (!target) {
      return false;
    }
    const provider = this.providersById.get(target.providerId);
    return provider?.protocol === protocol;
  }

  /**
   * Enforces global/provider/target enabled state, pinned URL match, and
   * resolves the runtime client secret and remote JWKS. Fails closed with a
   * structured non-sensitive `reason` code on any mismatch.
   */
  resolveTargetContext(
    definition: ServerConfig,
    protocol: FederationProtocol,
  ): ResolvedTargetContext {
    if (!this.isEnabled()) {
      throw new FederationPolicyError('federation_disabled');
    }
    if (definition.type !== 'streamable-http' || !definition.id || !definition.url) {
      throw new FederationPolicyError('unsupported_server_definition');
    }
    const target = this.targetsByServerId.get(definition.id);
    if (!target) {
      throw new FederationPolicyError('target_not_enrolled');
    }
    if (!target.enabled) {
      throw new FederationPolicyError('target_disabled');
    }
    if (definition.url !== target.expectedUrl) {
      throw new FederationPolicyError('target_url_mismatch');
    }
    const provider = this.providersById.get(target.providerId);
    if (!provider || provider.protocol !== protocol) {
      throw new FederationPolicyError('provider_mismatch');
    }
    if (!provider.enabled) {
      throw new FederationPolicyError('provider_disabled');
    }
    const clientSecret = resolveSecretRef(provider.clientSecretRef, this.env);
    if (!clientSecret) {
      throw new FederationPolicyError('missing_client_secret');
    }
    return {
      provider,
      target,
      clientSecret,
      jwks: this.getJwks(provider.jwksUri),
    };
  }

  private getJwks(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
    let jwks = this.jwksCache.get(jwksUri);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL(jwksUri));
      this.jwksCache.set(jwksUri, jwks);
    }
    return jwks;
  }

  /**
   * Builds a bounded abort signal for outbound token exchange HTTP calls,
   * combining request cancellation, orchestrator shutdown, and remaining grant lifetime.
   */
  createExchangeSignal(requestSignal: AbortSignal, grantExpiresAtMs: number): AbortSignal {
    const remainingMs = grantExpiresAtMs - Date.now();
    if (remainingMs <= 0) {
      throw new FederationPolicyError('grant_expired');
    }
    const boundedMs = Math.min(this.exchangeTimeoutMs, remainingMs, MAX_TIMEOUT_MS);
    return AbortSignal.any([
      requestSignal,
      this.lifetime.signal,
      AbortSignal.timeout(Math.max(1, boundedMs)),
    ]);
  }

  /**
   * Clamps the gateway credential deadline to `min(inbound.exp, downstream.exp)`
   * and returns the effective `expiresAt` (ms) plus a bounded `AbortSignal`.
   */
  clampCredentialDeadline(
    requestSignal: AbortSignal,
    inboundExpiresAtMs: number,
    downstreamExpSeconds: number,
  ): { expiresAt: number; signal: AbortSignal } {
    const expiresAt = Math.min(inboundExpiresAtMs, downstreamExpSeconds * 1000);
    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) {
      throw new FederationPolicyError('grant_expired');
    }
    return {
      expiresAt,
      signal: AbortSignal.any([
        requestSignal,
        this.lifetime.signal,
        AbortSignal.timeout(Math.min(remainingMs, MAX_TIMEOUT_MS)),
      ]),
    };
  }

  logAuditSuccess(context: FederationAuditContext): void {
    logger.info('Federated token exchange succeeded', {
      username: context.username,
      caller: context.caller,
      serverId: context.serverId,
      providerId: context.providerId,
      protocol: context.protocol,
      correlationId: context.correlationId,
      outcome: 'allowed',
    });
  }

  logAuditDenied(context: FederationAuditContext, reason: string): void {
    logger.warn('Federated token exchange denied', {
      username: context.username,
      caller: context.caller,
      serverId: context.serverId,
      providerId: context.providerId,
      protocol: context.protocol,
      correlationId: context.correlationId,
      outcome: 'denied',
      reason,
    });
  }

  /** Graceful teardown: unregisters strategies, aborts in-flight exchanges, clears state. */
  shutdown(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.unregisterCallbacks.length > 0) {
      const fn = this.unregisterCallbacks.pop();
      try {
        fn?.();
      } catch {
        // Idempotent best-effort cleanup on shutdown.
      }
    }
    this.lifetime.abort();
    this.providersById.clear();
    this.targetsByServerId.clear();
    this.jwksCache.clear();
  }
}
