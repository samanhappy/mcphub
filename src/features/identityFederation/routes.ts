import express, { type Request, type Response, type Router } from 'express';
import { authenticatedRouteRateLimiter } from '../../utils/rateLimit.js';
import { getServerDao, getSystemConfigDao } from '../../dao/DaoFactory.js';
import { requireManagementPermission } from '../../middlewares/managementPermission.js';
import { recordAuditEvent } from '../../services/auditService.js';
import { resolveForwardAuthRuntimeConfig } from '../../services/forwardAuthService.js';
import { hasPersonalAuthentication } from '../../utils/credentialTemplate.js';
import { logger } from '../../utils/logger.js';
import type { EeIdentityFederationRuntime } from './index.js';
import { inspectSecretRef } from './secretResolver.js';
import { ENTRA_OBO_STRATEGY_ID } from './strategies/entraObo.js';
import { RFC8693_STRATEGY_ID } from './strategies/rfc8693.js';
import {
  FederationValidationError,
  type FederationProviderInput,
  type FederationTargetInput,
} from './types.js';

export interface IdentityFederationRouterOptions {
  getRuntime: () => EeIdentityFederationRuntime | null;
  recordAudit?: typeof recordAuditEvent;
  /** Optional override for OIDC discovery HTTP fetch in tests. */
  fetchFn?: typeof fetch;
}

export interface DiagnosticCheckItem {
  check: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
}

class RouteError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const ALLOWED_PROVIDER_FIELDS = new Set([
  'name',
  'protocol',
  'enabled',
  'issuer',
  'jwksUri',
  'tokenEndpoint',
  'tenantId',
  'clientId',
  'clientAuthMethod',
  'clientSecretRef',
  'hubAudience',
  'allowedCallers',
  'inboundScopes',
  'allowedAlgorithms',
]);

const ALLOWED_TARGET_FIELDS = new Set([
  'providerId',
  'enabled',
  'expectedUrl',
  'targetAudience',
  'targetScopes',
  'requireExactDownstreamScopes',
]);

const rejectUnknownFields = (body: unknown, allowed: ReadonlySet<string>): void => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RouteError(400, 'invalid-body', 'Request body must be a JSON object');
  }
  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (!allowed.has(key)) {
      throw new RouteError(400, 'unknown-field', `Unsupported field '${key}'`);
    }
  }
};

export const createIdentityFederationRouter = (
  options: IdentityFederationRouterOptions,
): Router => {
  const router = express.Router();
  router.use(authenticatedRouteRateLimiter);
  const audit = options.recordAudit ?? recordAuditEvent;
  const fetchImpl = options.fetchFn ?? fetch;

  const requireRuntime = (): EeIdentityFederationRuntime => {
    const runtime = options.getRuntime();
    if (!runtime) {
      throw new RouteError(
        503,
        'unavailable',
        'Identity Federation is not enabled on this deployment (set MCPHUB_IDENTITY_FEDERATION_ENABLED=true)',
      );
    }
    return runtime;
  };

  const handle =
    (work: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        await work(req, res);
      } catch (error) {
        if (error instanceof RouteError) {
          res.status(error.status).json({ success: false, code: error.code, message: error.message });
          return;
        }
        if (error instanceof FederationValidationError) {
          res.status(400).json({ success: false, code: 'validation-error', message: error.message });
          return;
        }
        logger.error('[ee-federation] Admin route error:', error);
        res.status(500).json({
          success: false,
          code: 'internal-error',
          message: 'Failed to process Identity Federation request',
        });
      }
    };

  router.get(
    '/status',
    requireManagementPermission('system.config.manage'),
    handle(async (_req, res) => {
      const runtime = options.getRuntime();
      const systemConfig = await getSystemConfigDao().get();
      const forwardAuth = resolveForwardAuthRuntimeConfig(systemConfig);
      if (!runtime) {
        res.json({
          success: true,
          data: {
            enabled: false,
            storageMode: null,
            activeStrategies: [],
            providerCount: 0,
            targetCount: 0,
            forwardAuth: {
              enabled: forwardAuth.enabled,
              issuer: forwardAuth.issuer ?? null,
              audience: forwardAuth.audience,
            },
          },
        });
        return;
      }
      const snapshot = await runtime.store.loadSnapshot();
      res.json({
        success: true,
        data: {
          enabled: runtime.orchestrator.isEnabled(),
          storageMode: runtime.storageMode,
          activeStrategies: [RFC8693_STRATEGY_ID, ENTRA_OBO_STRATEGY_ID],
          providerCount: snapshot.providers.length,
          targetCount: snapshot.targets.length,
          forwardAuth: {
            enabled: forwardAuth.enabled,
            issuer: forwardAuth.issuer ?? null,
            audience: forwardAuth.audience,
          },
        },
      });
    }),
  );

  router.get(
    '/providers',
    requireManagementPermission('system.config.manage'),
    handle(async (_req, res) => {
      const runtime = requireRuntime();
      const providers = await runtime.store.listProviders();
      res.json({
        success: true,
        data: providers.map((provider) => ({
          ...provider,
          secretStatus: inspectSecretRef(provider.clientSecretRef),
        })),
      });
    }),
  );

  router.post(
    '/providers',
    requireManagementPermission('system.config.manage'),
    handle(async (req, res) => {
      const runtime = requireRuntime();
      rejectUnknownFields(req.body, ALLOWED_PROVIDER_FIELDS);
      const created = await runtime.store.upsertProvider(req.body as FederationProviderInput);
      await runtime.orchestrator.reload();
      await audit(req, {
        action: 'ee.federation.provider.create',
        targetType: 'system_config',
        targetId: created.id,
        outcome: 'success',
        changedFields: Object.keys(req.body as Record<string, unknown>),
        detail: { protocol: created.protocol, name: created.name },
      });
      res.status(201).json({
        success: true,
        data: { ...created, secretStatus: inspectSecretRef(created.clientSecretRef) },
      });
    }),
  );

  router.put(
    '/providers/:id',
    requireManagementPermission('system.config.manage'),
    handle(async (req, res) => {
      const runtime = requireRuntime();
      const existing = await runtime.store.getProvider(req.params.id);
      if (!existing) {
        throw new RouteError(404, 'not-found', 'Federation provider not found');
      }
      rejectUnknownFields(req.body, ALLOWED_PROVIDER_FIELDS);
      const updated = await runtime.store.upsertProvider({
        ...(req.body as FederationProviderInput),
        id: existing.id,
      });
      await runtime.orchestrator.reload();
      await audit(req, {
        action: 'ee.federation.provider.update',
        targetType: 'system_config',
        targetId: updated.id,
        outcome: 'success',
        changedFields: Object.keys(req.body as Record<string, unknown>),
        detail: { protocol: updated.protocol, name: updated.name },
      });
      res.json({
        success: true,
        data: { ...updated, secretStatus: inspectSecretRef(updated.clientSecretRef) },
      });
    }),
  );

  router.delete(
    '/providers/:id',
    requireManagementPermission('system.config.manage'),
    handle(async (req, res) => {
      const runtime = requireRuntime();
      const deleted = await runtime.store.deleteProvider(req.params.id);
      if (!deleted) {
        throw new RouteError(404, 'not-found', 'Federation provider not found');
      }
      await runtime.orchestrator.reload();
      await audit(req, {
        action: 'ee.federation.provider.delete',
        targetType: 'system_config',
        targetId: req.params.id,
        outcome: 'success',
        changedFields: ['deleted'],
      });
      res.json({ success: true, data: { deleted: true } });
    }),
  );

  router.get(
    '/targets',
    requireManagementPermission('system.config.manage'),
    handle(async (_req, res) => {
      const runtime = requireRuntime();
      const [targets, servers] = await Promise.all([
        runtime.store.listTargets(),
        getServerDao().findAll(),
      ]);
      const serverById = new Map(
        servers.filter((s) => Boolean(s.id)).map((s) => [s.id as string, s]),
      );
      res.json({
        success: true,
        data: targets.map((target) => {
          const live = serverById.get(target.serverId);
          return {
            ...target,
            serverName: live?.name ?? null,
            liveUrl: live?.url ?? null,
            urlDrift: live ? live.url !== target.expectedUrl : true,
          };
        }),
      });
    }),
  );

  router.put(
    '/targets/:serverId',
    requireManagementPermission('system.config.manage'),
    handle(async (req, res) => {
      const runtime = requireRuntime();
      rejectUnknownFields(req.body, ALLOWED_TARGET_FIELDS);
      const servers = await getServerDao().findAll();
      const server = servers.find((s) => s.id === req.params.serverId);
      if (!server) {
        throw new RouteError(404, 'server-not-found', `No MCP server found with id '${req.params.serverId}'`);
      }
      if (server.type !== 'streamable-http' || !server.url) {
        throw new RouteError(
          400,
          'unsupported-server',
          'Identity Federation targets must be Streamable HTTP MCP servers with a configured URL',
        );
      }
      if (hasPersonalAuthentication(server)) {
        throw new RouteError(
          400,
          'personal-auth-conflict',
          'Cannot enroll a server that already uses personal authentication credentials',
        );
      }
      const body = req.body as Omit<FederationTargetInput, 'serverId'>;
      const saved = await runtime.store.upsertTarget({
        ...body,
        serverId: req.params.serverId,
        expectedUrl: body.expectedUrl || server.url,
      });
      await runtime.orchestrator.reload();
      await audit(req, {
        action: 'ee.federation.target.upsert',
        targetType: 'system_config',
        targetId: saved.serverId,
        outcome: 'success',
        changedFields: Object.keys(req.body as Record<string, unknown>),
        detail: { providerId: saved.providerId, serverName: server.name },
      });
      res.json({
        success: true,
        data: {
          ...saved,
          serverName: server.name,
          liveUrl: server.url,
          urlDrift: server.url !== saved.expectedUrl,
        },
      });
    }),
  );

  router.delete(
    '/targets/:serverId',
    requireManagementPermission('system.config.manage'),
    handle(async (req, res) => {
      const runtime = requireRuntime();
      const deleted = await runtime.store.deleteTarget(req.params.serverId);
      if (!deleted) {
        throw new RouteError(404, 'not-found', 'Federation target not found');
      }
      await runtime.orchestrator.reload();
      await audit(req, {
        action: 'ee.federation.target.delete',
        targetType: 'system_config',
        targetId: req.params.serverId,
        outcome: 'success',
        changedFields: ['deleted'],
      });
      res.json({ success: true, data: { deleted: true } });
    }),
  );

  router.post(
    '/providers/:id/diagnose',
    requireManagementPermission('system.config.manage'),
    handle(async (req, res) => {
      const runtime = requireRuntime();
      const provider = await runtime.store.getProvider(req.params.id);
      if (!provider) {
        throw new RouteError(404, 'not-found', 'Federation provider not found');
      }

      const checks: DiagnosticCheckItem[] = [];

      // 1. Secret reference resolution
      const secretStatus = inspectSecretRef(provider.clientSecretRef);
      checks.push(
        secretStatus.resolved
          ? {
              check: 'client_secret_ref',
              status: 'ok',
              message: `Secret reference ${provider.clientSecretRef} is resolved in runtime environment`,
            }
          : {
              check: 'client_secret_ref',
              status: 'error',
              message: `Secret reference ${provider.clientSecretRef} is not set in runtime environment`,
            },
      );

      // 2. Forward Auth alignment
      const systemConfig = await getSystemConfigDao().get();
      const forwardAuth = resolveForwardAuthRuntimeConfig(systemConfig);
      if (!forwardAuth.enabled) {
        checks.push({
          check: 'forward_auth',
          status: 'error',
          message: 'Forward Auth is disabled; inbound JWT verification is required for Identity Federation',
        });
      } else if (forwardAuth.issuer !== provider.issuer) {
        checks.push({
          check: 'forward_auth',
          status: 'error',
          message: `Forward Auth issuer (${forwardAuth.issuer ?? 'unset'}) does not match provider issuer`,
        });
      } else if (!forwardAuth.audience.includes(provider.hubAudience)) {
        checks.push({
          check: 'forward_auth',
          status: 'error',
          message: `Forward Auth audience does not include provider hubAudience (${provider.hubAudience})`,
        });
      } else {
        checks.push({
          check: 'forward_auth',
          status: 'ok',
          message: 'Forward Auth issuer and audience match this federation provider',
        });
      }

      // 3. Protocol-specific operator alignment
      if (provider.protocol === 'keycloak_rfc8693') {
        checks.push({
          check: 'keycloak_claims',
          status: forwardAuth.usernameClaim === 'preferred_username' ? 'ok' : 'warn',
          message:
            forwardAuth.usernameClaim === 'preferred_username'
              ? 'Forward Auth usernameClaim is preferred_username (ensure Keycloak clients include sub & preferred_username mappers)'
              : `Forward Auth usernameClaim is "${forwardAuth.usernameClaim}"; Keycloak typically uses "preferred_username"`,
        });
      } else if (provider.protocol === 'casdoor_rfc8693') {
        checks.push({
          check: 'casdoor_claims',
          status: forwardAuth.usernameClaim === 'name' ? 'ok' : 'warn',
          message:
            forwardAuth.usernameClaim === 'name'
              ? 'Forward Auth usernameClaim is "name" (matches Casdoor access token claims)'
              : `Forward Auth usernameClaim is "${forwardAuth.usernameClaim}"; Casdoor access tokens typically use "name"`,
        });
      } else if (provider.protocol === 'entra_obo') {
        const expectedPrefix = `https://login.microsoftonline.com/${provider.tenantId}/v2.0`;
        checks.push({
          check: 'entra_v2_issuer',
          status: provider.issuer === expectedPrefix ? 'ok' : 'warn',
          message:
            provider.issuer === expectedPrefix
              ? 'Provider issuer matches Microsoft Entra ID v2.0 tenant issuer format'
              : `Expected Entra ID v2.0 issuer "${expectedPrefix}" for tenant ${provider.tenantId}`,
        });
      }

      // 4. OIDC discovery reachability check
      const discoveryUrl = `${provider.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
      try {
        const response = await fetchImpl(discoveryUrl, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(3_000),
        });
        if (!response.ok) {
          checks.push({
            check: 'oidc_discovery',
            status: 'warn',
            message: `OIDC discovery returned HTTP ${response.status}`,
          });
        } else {
          const doc = (await response.json()) as {
            issuer?: string;
            jwks_uri?: string;
            token_endpoint?: string;
          };
          const mismatches: string[] = [];
          if (doc.issuer && doc.issuer !== provider.issuer) mismatches.push('issuer');
          if (doc.jwks_uri && doc.jwks_uri !== provider.jwksUri) mismatches.push('jwks_uri');
          if (doc.token_endpoint && doc.token_endpoint !== provider.tokenEndpoint) {
            mismatches.push('token_endpoint');
          }
          checks.push(
            mismatches.length === 0
              ? {
                  check: 'oidc_discovery',
                  status: 'ok',
                  message: 'OIDC discovery reachable and matches issuer, jwksUri and tokenEndpoint',
                }
              : {
                  check: 'oidc_discovery',
                  status: 'warn',
                  message: `OIDC discovery reachable but differs on: ${mismatches.join(', ')}`,
                },
          );
        }
      } catch {
        checks.push({
          check: 'oidc_discovery',
          status: 'warn',
          message: 'OIDC discovery endpoint could not be reached within 3s',
        });
      }

      const ok = checks.every((item) => item.status !== 'error');
      res.json({ success: true, data: { providerId: provider.id, ok, checks } });
    }),
  );

  return router;
};
