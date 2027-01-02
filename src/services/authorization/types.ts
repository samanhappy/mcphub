import type { BearerKeyKind, ServerVisibility } from '../../types/index.js';

export type AuthMethod =
  | 'dashboard_jwt'
  | 'better_auth'
  | 'forward_auth'
  | 'oauth_server'
  | 'bearer_key_system'
  | 'bearer_key_user'
  | 'hosted_key'
  | 'skip_auth'
  | 'anonymous';

/**
 * Verified calling application/client identity extracted strictly from
 * cryptographically verified tokens (Forward Auth JWKS JWT or stored OAuth
 * access tokens). Never populated from untrusted client headers, and never
 * carries raw tokens or secrets.
 */
export interface VerifiedActor {
  type: 'oidc_client' | 'oauth_client' | 'service_account';
  id: string;
  issuer?: string;
  scopes?: readonly string[];
}

export interface AuthorizationPrincipal {
  userId?: string;
  username: string;
  isAdmin: boolean;
  allowStdioInstall?: boolean;
  userGroups: readonly string[];
  credentialEligible: boolean;
}

export interface AuthorizationCredentialBoundary {
  keyId?: string;
  keyName?: string;
  keyKind?: BearerKeyKind;
  accessType?: 'all' | 'groups' | 'servers' | 'custom' | 'exclude';
  allowedGroupIds?: readonly string[];
  allowedServerNames?: readonly string[];
  excludedServerNames?: readonly string[];
  tokenScopes?: readonly string[];
}

export interface AuthorizationSubject {
  /** Verified authentication method; never derived from untrusted request input. */
  authMethod: AuthMethod;
  /** Canonical user principal when authenticated as a user; undefined for anonymous or unowned system keys. */
  principal?: AuthorizationPrincipal;
  /** Verified calling client/application identity when available. */
  actor?: VerifiedActor;
  /** Credential-level restriction boundaries presented with the request. */
  credential?: AuthorizationCredentialBoundary;
  /** Populated only when acting on behalf of another user via an explicit delegation flow. */
  delegatedForUserId?: string;
}

export type AuthorizationAction =
  // MCP data plane
  | 'server.discover'
  | 'server.invoke'
  | 'tool.discover'
  | 'tool.invoke'
  | 'prompt.discover'
  | 'prompt.get'
  | 'resource.discover'
  | 'resource.read'
  | 'skill.discover'
  | 'skill.read'
  | 'group.connect'
  // Resource & configuration management
  | 'server.config.read'
  | 'server.secret.read'
  | 'server.manage'
  | 'server.manage.all'
  | 'server.create'
  | 'server.list'
  | 'group.read'
  | 'group.manage'
  | 'group.manage.all'
  | 'group.create'
  | 'prompt.manage'
  | 'prompt.list'
  | 'resource.manage'
  | 'resource.list'
  | 'skill.manage'
  | 'skill.manage.all'
  | 'skill.create'
  | 'skill.list'
  | 'template.export'
  | 'template.import'
  | 'settings.read'
  | 'cost.read'
  | 'market.read'
  | 'registry.read'
  // Governance, security & audit
  | 'policy.read'
  | 'policy.manage'
  | 'role.read'
  | 'role.manage'
  | 'binding.read'
  | 'binding.manage'
  | 'credential.self.read'
  | 'credential.self.manage'
  | 'credential.manage'
  | 'key.self.read'
  | 'key.self.create'
  | 'key.self.manage'
  | 'key.manage'
  | 'oauth.client.read'
  | 'oauth.client.create'
  | 'oauth.client.self.manage'
  | 'oauth.client.manage'
  | 'user.read'
  | 'user.manage'
  | 'activity.read'
  | 'audit.read'
  | 'audit.export'
  | 'audit.manage'
  | 'diagnostics.read'
  | 'diagnostics.manage'
  | 'system.config.read'
  | 'system.config.manage'
  | 'system.config.export'
  | 'settings.safe.manage';

export type AuthorizationResourceType =
  | 'system'
  | 'workspace'
  | 'group'
  | 'server'
  | 'tool'
  | 'prompt'
  | 'resource'
  | 'skill'
  | 'user'
  | 'key'
  | 'oauth_client'
  | 'audit'
  | 'policy';

/**
 * Legacy resource attributes loaded from trusted DAOs/snapshots for the
 * built-in legacy compatibility evaluator.
 */
export interface AuthorizationLegacyResourceMetadata {
  owner?: string;
  visibility?: ServerVisibility;
  sharedWithUsers?: readonly string[];
  sharedWithUserGroups?: readonly string[];
  /** Bearer key kind, so a key gate can require a user-owned key rather than any key with a matching owner. */
  keyKind?: string;
}

export interface AuthorizationResource {
  type: AuthorizationResourceType;
  /** Canonical immutable identifier (e.g., server UUID, group UUID, user UUID, workspace UUID). */
  id?: string;
  /** Display or lookup name (e.g., serverName, canonical upstream tool name, resource URI). */
  name?: string;
  serverId?: string;
  serverName?: string;
  groupId?: string;
  workspaceId?: string;
  legacy?: AuthorizationLegacyResourceMetadata;
}

export type AuthorizationRouteKind =
  | 'mcp_global'
  | 'mcp_group'
  | 'mcp_server'
  | 'mcp_smart'
  | 'openapi_scoped'
  | 'openapi_legacy'
  | 'dashboard_api'
  // Management tools served over MCP at /mcp-admin (ADR 0007). Management
  // actions only: data-plane actions are never evaluated on this route.
  | 'mcp_admin'
  | 'internal';

export interface ServerGroupGrantContext {
  groupId: string;
  serverName: string;
}

export interface AuthorizationContext {
  routeKind: AuthorizationRouteKind;
  routeGroupId?: string;
  /**
   * Set only by the server-side group grant resolver. The legacy evaluator accepts it
   * for server.discover/server.invoke of this exact server; other evaluators remain
   * authoritative and may ignore or deny it.
   */
  groupGrant?: ServerGroupGrantContext;
  /** Preflight check before a specific tool/resource name is locked (matches toolPolicy potential=true). */
  potential?: boolean;
  correlationId?: string;
  /** Request-scoped memoization map shared across authorization checks in a single request. */
  memo?: Map<string, unknown>;
}

export interface AuthorizationRequest {
  subject: AuthorizationSubject;
  action: AuthorizationAction;
  resource: AuthorizationResource;
  context: AuthorizationContext;
}

export interface AuthorizationDecision {
  allowed: boolean;
  effect: 'allow' | 'deny';
  /** Machine-readable reason code for internal logging, diagnostics, and redacted audit events. */
  reason: string;
  matchedRuleIds?: string[];
  matchedBindingIds?: string[];
  policyRevision?: string;
  mode: 'legacy' | 'managed';
  evaluatorId?: string;
  /**
   * Set on a deny produced by an ownership-shaped rule rather than by a policy
   * or administrator rule, so capability reporting can present "you may act on
   * resources you own" instead of a hard deny. It never widens a decision, and
   * an allow must never carry it.
   *
   * It describes the rule, not the resolved target: a deny may carry it even
   * when owning that particular resource would not have allowed the operation,
   * such as a system bearer key whose owner matches the caller. Capability
   * reporting evaluates a synthetic system resource precisely so the reported
   * state reflects the rule rather than one target.
   */
  scoped?: boolean;
}

/**
 * Redacted, structured authorization decision event emitted to registered audit
 * listeners. Never includes raw tokens, secrets, headers, or tool arguments.
 */
export interface AuthorizationAuditEvent {
  timestamp: string;
  action: AuthorizationAction;
  decision: 'allow' | 'deny';
  reason: string;
  mode: 'legacy' | 'managed';
  evaluatorId: string;
  subject: {
    authMethod: AuthMethod;
    userId?: string;
    username?: string;
    keyId?: string;
    keyKind?: BearerKeyKind;
    actorType?: VerifiedActor['type'];
    actorId?: string;
    actorIssuer?: string;
  };
  resource: {
    type: AuthorizationResourceType;
    id?: string;
    name?: string;
    serverId?: string;
    serverName?: string;
    groupId?: string;
    workspaceId?: string;
  };
  context: {
    routeKind: AuthorizationRouteKind;
    routeGroupId?: string;
    potential?: boolean;
    correlationId?: string;
  };
  matchedRuleIds?: string[];
  matchedBindingIds?: string[];
  policyRevision?: string;
}

export type AuthorizationAuditListener = (
  event: AuthorizationAuditEvent,
) => void | Promise<void>;

/**
 * Multi-strategy Policy Decision Point (PDP) SPI.
 *
 * Registered evaluators are consulted before falling back to the built-in
 * legacy evaluator. When multiple registered evaluators apply to the same
 * request, or when any evaluator throws, the engine fails closed (deny).
 */
export interface AuthorizationEvaluator {
  readonly id: string;
  /** Whether this evaluator governs the request. */
  applies(request: AuthorizationRequest): Promise<boolean> | boolean;
  /** Evaluate a single authorization request. */
  evaluate(request: AuthorizationRequest): Promise<AuthorizationDecision>;
  /** Optional batch evaluation for high-throughput discovery paths (e.g., tools/list). */
  evaluateBatch?(requests: readonly AuthorizationRequest[]): Promise<AuthorizationDecision[]>;
  /**
   * Optional synchronous check used by synchronous PEPs (such as AuthorizationService.can).
   * When custom evaluators are registered and any evaluator omits synchronous support,
   * synchronous evaluation fails closed.
   */
  appliesSync?(request: AuthorizationRequest): boolean;
  /** Optional synchronous evaluator counterpart to `evaluate`. */
  evaluateSync?(request: AuthorizationRequest): AuthorizationDecision;
}
