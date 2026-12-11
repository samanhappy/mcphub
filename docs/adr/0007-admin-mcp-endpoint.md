# Admin MCP endpoint: the management plane over MCP, on its own route and credentials

Status: proposed. The direction (a dedicated route outside `/mcp/:group`, credentials that must resolve to a principal, per-tool authorization through the management-plane engine, no upstream content in the admin session) was agreed with the maintainer in [#1748](https://github.com/samanhappy/mcphub/issues/1748). This ADR records the design note from that thread and settles the points raised in review: `update_system_config` modifying the settings that govern its own authorization, the secrets carried by the `/api/settings` payload, and key creation (§7). The implementation of all three rollout phases is in [#1758](https://github.com/samanhappy/mcphub/pull/1758), together with this ADR.

## Context

MCPHub can be managed through the dashboard, the REST management API and the CLI, but not over MCP. Its users work inside MCP clients, and group design (which servers, which tools, which instructions) is iterative work an agent is well placed to do, if it can see the tool inventory and change the configuration.

The existing MCP routes cannot carry this. They are data-plane routes: depending on configuration they accept OAuth tokens, forward-auth identity, scoped keys or no credential at all (`validateBearerAuth` in `src/services/sseService.ts` returns a valid anonymous result when `routing.enableBearerAuth` is off), and every session they serve receives upstream tool results, the main prompt-injection channel. A management surface needs the opposite on both counts: a principal on every request, and no upstream content in the context that holds management tools.

## Decision

### 1. Scope

The endpoint is the management plane carried over the MCP transport. It reads servers, groups, tools, keys and system settings, and (in later phases) composes groups, tunes per-server tool selection, writes group instructions and revokes keys. It is not a data-plane route: it never calls an upstream tool, prompt or resource.

Users, roles, policies, OAuth clients, audit management, market and cloud installs, and stdio server creation (see §7) stay out of the first version.

### 2. Route

The endpoint is served at `${basePath}/mcp-admin` (POST, GET and DELETE, like the other Streamable HTTP routes).

- **One path segment.** `/admin/mcp` is not usable: it matches the existing user-scoped route `/:user/mcp/:group(.*)?` with `user = admin`, and `admin` is the default account name. A path under `/mcp/` would fall into group, server and `$smart` resolution. `/mcp-admin` matches neither pattern.
- It is registered before the user-scoped routes, never matched by group, server, `$smart` or global routing, never listed in any group, and does not go through `smartRoutingPathMiddleware` or `sseUserContextMiddleware`.
- It has no user-scoped variant and no legacy SSE variant.
- It is stateless: no tool keeps per-session state, so no session is created or rebuilt and the session-owner machinery is not involved.

### 3. Enablement

- Off by default: `systemConfig.adminMcp.enabled` (default `false`), with `MCPHUB_ADMIN_MCP` as an environment override. While off, the route answers 404.
- `systemConfig.adminMcp.readOnly` (default `true` while only read tools exist) hides write tools entirely: they are not listed and cannot be called.
- Both settings are managed from the dashboard settings page, in the same change that introduces them.
- **Hosted mode:** disabled. Hosted API keys authenticate as `isAdmin` today, and scoping the endpoint to a tenant needs a control-plane design of its own. In hosted mode the route answers 404 regardless of configuration.

### 4. Authentication

The endpoint has its own authenticator. It does not reuse `validateBearerAuth`, whose behaviour with bearer auth disabled is correct for data-plane routes and wrong here. Every request must resolve to a principal; there is no anonymous result.

Accepted, in this order (mirroring the precedence in `src/middlewares/auth.ts` and `sseService.ts`):

1. **Forward auth** (`auth.forwardAuth`, JWKS-verified JWT), then the pluggable inbound identity strategies that govern the `dashboard_api` surface. A strategy limited to the `mcp` surface (the default) does not reach this endpoint: it was configured for the data plane. As elsewhere, a token from the configured issuer either authenticates or is rejected, with no fallback (ADR 0005).
2. **System bearer keys** with `kind: 'system'` and `accessType: 'all'`, only while `routing.enableBearerAuth` is on, which is the rule `auth.ts` applies to the dashboard API. A key that matches but is scoped or user-level is rejected outright; it does not fall through to the OAuth check.
3. **MCPHub-issued OAuth access tokens** bound to the endpoint's own resource URL (see below).

Rejected: user-level keys, scoped system keys, dashboard JWTs (`x-auth-token`, `?token=`), Better Auth session cookies, hosted API keys, and requests without a credential. A rejected request gets 401 with a `WWW-Authenticate` header pointing at the endpoint's protected-resource metadata.

**`routing.skipAuth`:** while it is on, the endpoint answers 403 to every request, whatever the credential, and logs why. That path produces an `isAdmin` guest for the dashboard API, and an endpoint that stays up beside it would only make that exposure reachable from one more place.

**Protected resource.** The endpoint is its own OAuth protected resource and publishes its own metadata at `/.well-known/oauth-protected-resource` followed by the endpoint path, base path included (`getResourceMetadataUrl`). Access and refresh tokens are already bound to the exact resource URL they were issued for (`resolveOAuthUserFromToken` rejects a token whose stored resource differs from the expected one), so a token issued for a group route cannot be replayed against the admin route, and the reverse. The expected resource is derived from the request on every call, per the OAuth protected-resource audience invariant in `docs/agents/architecture.md`.

**No dedicated OAuth scope.** The resource binding is the boundary, and it is already enforced. MCP routes do not gate access on OAuth scopes today (a token's scopes are recorded on the verified actor, not checked), and introducing scope enforcement for a single route would add a second mechanism with its own failure modes. Instead, the consent screen names the admin endpoint explicitly when it is the requested resource, so the elevated access is visible at approval time. A dedicated scope can be added later if MCP routes start enforcing scopes generally.

### 5. Authorization

Every tool declares the management action of the REST route it mirrors (`server.list`, `server.manage`, `group.read`, `group.manage`, `key.self.read`, `system.config.read`, `diagnostics.read`, `cost.read`, …) and is evaluated by the same `authorizationEngine` call as `requireManagementPermission`, including the resource resolver for resource-scoped actions.

- **Tools dispatch through the management API itself.** A tool does not call controllers or DAOs directly: it issues in-process calls to the authenticated REST router (`getManagementRouter()`), with a request that carries the authenticated principal and no client credential. Each call goes through the route's own `requireManagementPermission` gate, resource resolver, validation, configuration transaction and audit, exactly as a dashboard request would. A tool is a curated sequence of API calls plus a projection of the result (§8), so it cannot do anything the same principal could not do through the API.
- The evaluation core of `requireManagementPermission` moves into a shared function (`evaluateManagementDecision`) that takes the principal, action, resource and route kind. The REST middleware calls it; requests dispatched by the admin endpoint carry their origin, so the same call evaluates them with `routeKind: 'mcp_admin'` and the principal's real authentication method (`oauth_server`, `bearer_key_system`, `forward_auth`). Its fail-closed behaviour is kept: an evaluation error denies, and a resolver that finds nothing answers "not found", not "forbidden".
- A new route kind, `mcp_admin`, joins `dashboard_api` in `AuthorizationRouteKind`. Data-plane actions (`server.discover`, `server.invoke`, …) are never evaluated on it.
- A test asserts the tool-to-action map against the REST route table: every route a tool calls must exist and be gated, and the tool's declared action must be one of those gates. The MCP surface cannot drift into being more permissive than the API.
- A non-admin principal gets exactly what the engine already grants it on its own resources. The endpoint is not admin-only by construction; it is as permissive as the management API and no more.
- Tool listing is filtered by the same evaluation, so a principal does not see tools it cannot call. For resource-scoped actions the listing asks whether the principal may act on some resource (a `scoped` outcome counts); the call itself is still evaluated against the actual resource.

### 6. Isolation from upstream content

- **Enforced by the server.** The endpoint exposes management tools only. There is no `call_tool`, no proxied prompt or resource, and no passthrough of any kind, so upstream tool results never enter a session that holds admin tools. `list_tools` returns metadata, never results.
- **Recommended, not enforceable.** An agent should hold the admin connection on its own and read tool inventories through `list_tools`, not be connected to a regular group at the same time. The server cannot see what else a client is connected to, so the documentation and the tool descriptions say so explicitly.
- **Logs.** `get_logs` returns lines written by the hub process only, at most 200 entries of at most 500 characters. Upstream stderr, which the hub re-logs under its own process, is dropped. Other hub lines can still quote upstream error text, so the tool description marks log text as data.
- **Descriptions are still upstream text.** `list_tools` returns the effective description (the per-tool override when one is set) and returns the upstream original only on explicit request (`include_upstream_description: true`). Parameter descriptions inside `inputSchema` are not covered by the override, so by default `list_tools` returns parameter names, types and required flags without their descriptions.

### 7. Write safety

- **`update_system_config` uses an allow-list, not a deny-list.** It accepts only fields that cannot change who is authenticated, what they are authorized to do, what code runs on the host, or what network the hub reaches. A field added to `SystemConfig` later is not writable through this endpoint until it is added to the list deliberately. The initial list is `dashboardName`, `normalizeToolNames`, `nameSeparator`, the tuning fields of `smartRouting` (`enabled`, `progressiveDisclosure`, `serverDescriptionMode`, `similarityThreshold`, `fullSchemaTopN`, `toolDefinitionFields`) and of `toolResultCompression` (`enabled`, `minTokens`, `maxOutputTokens`, `strategy`). The rest of `smartRouting` stays out: `dbUrl`, the provider URLs, keys and models decide where tool data is sent, and code mode runs code. Among the fields that stay out: `routing.skipAuth`, `routing.enableBearerAuth`, `routing.bearerAuthHeaderName`, `routing.allowAuthorizationPassthrough`, the whole of `auth` (`forwardAuth`, `betterAuth`, `allowRegistration`), `oauthServer`, `oauth`, `toolPolicies`, `network`, `install` (package registries and proxies decide which code a stdio install runs, and `install.baseUrl` decides the public resource URL that OAuth tokens are bound to), `activityLog`, `audit`, `fileStaging`, `mcpRouter` and `adminMcp` itself. A request that touches a non-writable field is rejected as a whole, naming the fields, and changes nothing. `confirm: true` is no substitute for this rule: the agent supplies that argument itself.
- **No stdio servers.** `add_server` and `update_server` accept remote transports only (`streamable-http`, `sse`, `openapi`) and refuse to change a server's transport to `stdio` or change its command, arguments or environment. A stdio server is a command executed on the host; through this endpoint, a successful prompt injection would become code execution. Stdio servers remain manageable from the dashboard and the REST API under their existing rules.
- **No credential minting.** The endpoint never creates access that outlives the session. There is no `create_key`. `update_key` may only revoke or narrow: rename a key, disable it, or set or bring forward its `expiresAt`. It refuses to re-enable a key, extend or remove an expiry, or change `accessType`, `allowedGroups`, `allowedServers`, `excludedGroups`, `excludedServers`, `kind` or `owner`; a request that touches any of these is rejected as a whole, naming the fields, and changes nothing. A key with `accessType=all` survives the session that created it, so one injected call would leave independent long-term access behind, the same escape as a stdio command. Keys are created and widened from the dashboard and the REST API under their existing rules.
- **Destructive tools require `confirm: true`** (`remove_server`, `delete_group`, `delete_key`, `remove_server_from_group`), and so does an `update_group` call that changes a group's visibility or sharing, since that changes who can use the group's tools. Without it they return a preview of what would change and change nothing.
- **Audit.** Every write goes to the audit log with the principal and the authentication method, as dashboard writes do, plus a surface marker (`admin_mcp`), so activity through this endpoint is distinguishable. `AuditActorVia` gains `oauth` for writes made with an OAuth token, which the dashboard never needed.

### 8. Secrets

Read tools project explicit fields. They never reuse an existing response bundle, and a field is returned only if the projection names it. `/api/settings` shows why: for admins it returns `oauthTokens`, `userConfigs`, `users` (whose DAO projection includes the bcrypt `password`) and `oauthClients` (which include `clientSecret`).

- **Never returned:** user passwords and password hashes, OAuth client secrets, OAuth access and refresh tokens, user configs, bearer key values and hashes, LLM provider API keys and other credentials in the system config (reported as set or unset), and upstream OAuth state.
- **Server env and headers** are reported by name only, visible and hidden values alike (`serverConfigPresenter.ts` decides which values the API itself returns; the projection drops all of them).
- **URLs** lose their user info and query values; query parameter names stay, so `?api_key=…` shows that a key is passed in the URL without showing it. For stdio servers the projection reports the command and the number of arguments, never the arguments, which often carry credentials.
- **Key values** are never returned: the endpoint does not create keys (§7), so there is no creation result to show them in.
- Users and OAuth clients are outside the first tool surface (§1). If they are added later, their projections are field allow-lists that exclude `password` and `clientSecret`.

That `/api/settings` returns these fields to admins today is independent of this endpoint and is tracked separately.

### 9. Tool surface and naming

Tool names are flat (`list_servers`, `create_group`, …) without a prefix: MCP clients already namespace tools by server, so a prefix would only repeat the connection name.

| Area        | Read                                                | Write                                                                                                                                                                   |
| ----------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Servers     | `list_servers`, `get_server`                        | `add_server`, `update_server`, `toggle_server`, `reload_server`, `remove_server`                                                                                        |
| Tools       | `list_tools` (per server or group)                  | `set_tool_enabled`, `set_tool_description`                                                                                                                              |
| Groups      | `list_groups`, `get_group`                          | `create_group`, `update_group` (including `instructions` and `visibility`), `delete_group`, `add_server_to_group`, `remove_server_from_group`, `set_group_server_tools` |
| Keys        | `list_keys`                                         | `update_key` (revoke and narrow only, §7), `delete_key`                                                                                                                 |
| Settings    | `get_system_config`, `get_settings_overview`        | `update_system_config`                                                                                                                                                  |
| Diagnostics | `get_system_status`, `get_logs`, `get_context_cost` | none                                                                                                                                                                    |

### 10. Rollout

1. Route, authenticator, the shared authorization core and `mcp_admin` route kind, the settings toggles in the dashboard, and the read tools.
2. Write tools for servers, groups and tool selection, with `confirm`, previews and audit.
3. Key revocation (`update_key`, `delete_key`) and `update_system_config` with the allow-list.

Each phase ships with its documentation (EN and ZH) and its tests. The three phases were implemented together; the boundaries above remain the order in which they can be reviewed or enabled.

## Considered options

- **A built-in group such as `/mcp/$admin`** (the original proposal in #1748). Rejected: it lives in the group namespace and goes through group routing and `sseUserContextMiddleware`, whose credential chain admits anonymous and scoped access by configuration.
- **Reusing the data-plane authentication chain with an admin check on top.** Rejected: the chain's anonymous and scoped-key outcomes would each need a special case, and a later change to that chain would silently change the admin endpoint.
- **Wrapping the management API as an OpenAPI upstream server.** Not available: the management API has no OpenAPI spec (`/api/openapi.json` is generated from upstream tools). Even with one, it would need a long-lived all-access key, would have no curated or safe tool surface, and would place management tools in a regular group next to upstream content.
- **The CLI from an agent shell.** Requires a local install and is not available to remote or cloud clients.
- **Relying on `confirm: true` for sensitive settings.** Rejected: the agent supplies the argument itself, so it guards against mistakes, not against an injected instruction.
- **A deny-list of sensitive settings.** Rejected: every new field would be writable until someone remembered to add it.
- **A dedicated OAuth scope.** Deferred (§4).

## Consequences

- An agent can inspect and, from phase 2, reorganize the hub through MCP, with the same authorization outcome as the management API for the same principal.
- The authorization core of `requireManagementPermission` becomes a shared function; behaviour of the REST middleware is unchanged and stays covered by its existing tests.
- `AuthorizationRouteKind` gains `mcp_admin`, `AuditActorVia` gains `oauth`, and `SystemConfig` gains `adminMcp` (persisted through every layer listed in `docs/agents/architecture.md`).
- Settings that change authentication, authorization, host code execution or network reach stay dashboard- and API-only. Raising that boundary later requires amending this ADR.
- Residual risk: tool names, server names, group instructions and per-tool description overrides are text an administrator or an upstream server wrote, and they reach the agent. Parameter descriptions are dropped by default and upstream descriptions are opt-in, but an override or an instruction written from an upstream suggestion carries that text forward.
