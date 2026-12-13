# JWT bearer grant links identity assertions to existing users through explicit trust rules

Status: proposed for #1477 (enterprise-managed authorization with ID-JAG).
Downstream only: MCPHub accepts identity assertions; it does not obtain them for
upstream servers.

## Context

MCP enterprise-managed authorization lets a client such as an AI assistant
exchange a signed identity assertion grant (ID-JAG) at MCPHub's token endpoint
through the RFC 7523 JWT bearer grant, without a browser sign-in. The assertion
names the user by an issuer-scoped `sub` that MCPHub has never seen, and by
`email`. The users it must reach already exist locally, typically created by
Better Auth single sign-on, and own personal credentials and permissions.

ADR 0005 forbids linking an external identity to an existing account by email,
because any issuer could then claim any account. Creating new users, as forward
auth does, would leave every person without their credentials and is not what
enterprise-managed authorization is for.

## Decision

An operator may opt in per issuer to link assertions to existing users by email,
under an explicit trust rule. This is a deliberate, narrow exception to ADR 0005.

- **Configuration only, never the dashboard.** Trusted issuers are read from the
  settings file or `OAUTH_JWT_BEARER_*` environment variables. The dashboard API
  never writes them: a trusted issuer can assert any user in its domains, so
  adding one must require access to the deployment, not just an administrator
  session.
- **Per-issuer trust rule.** Each issuer lists the email domains it may assert
  and the `client_id` values that may present its assertions. An assertion for
  another domain or client is refused. Only users created through single sign-on
  (a Better Auth `ssoUserId`, not forward auth) are linked unless the operator
  turns that off for the issuer.
- **Exact, unambiguous match.** The email must match exactly one local user,
  ignoring case. No user is ever created.
- **Pinned after first use.** The first successful exchange stores the link
  (`issuer`, SHA-256 of `sub`) → username. From then on only that link counts:
  the same subject with another email, the same email with another subject, or a
  second subject for the same user and issuer is refused.
- **No management access.** Administrators, disabled users and assertions issued
  before a user's suspension are refused. The grant never opens the dashboard
  API; tokens are MCP transport credentials like other OAuth tokens.

## Verification rules

The issuer must match the allowlist exactly, including its path, before anything
is fetched. Keys come from the `jwks_uri` in the issuer's own
`/.well-known/openid-configuration`, whose `issuer` must equal the assertion
issuer. Only asymmetric algorithms are accepted, `typ` must be
`oauth-id-jag+jwt`, `aud` must contain MCPHub's issuer, `client_id` must equal
the requesting client, and `iss`, `sub`, `aud`, `exp`, `iat` and `jti` are
required with 60 seconds of clock tolerance. Each `jti` is accepted once. The
token is bound to exactly one MCP resource from the assertion or the `resource`
parameter, which must agree, and must be on the allowlist (default
`<public URL>/mcp`). Optional per-issuer rules require an `amr` value (for
example multi-factor authentication) and a maximum `auth_time` age.

## Consequences

Tokens are short-lived (default one hour) and have no refresh token; the client
presents a fresh assertion. Revocation at the identity provider takes effect at
the next exchange, not for tokens already issued. Without replica mode, replay
protection is per process; replicas share spent assertion ids through
`oauth_state`. Linking an account under a different rule, or by explicit admin
action, remains out of scope.
