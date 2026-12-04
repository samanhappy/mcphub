import type { Request, Response } from 'express';
import {
  registerAuthorizationEvaluator,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { getToolPolicy } from '../../src/services/toolPolicyService.js';
import { getScopedOpenAPIToolsAsync } from '../../src/services/openApiGeneratorService.js';
import { userContextMiddleware } from '../../src/middlewares/userContext.js';
import { resolveOAuthAuthFromToken } from '../../src/utils/oauthBearer.js';
import type { IGroup, Tool } from '../../src/types/index.js';

const mockSystemConfigGet = jest.fn();
const mockServerFindAll = jest.fn();
const mockGroupFindByName = jest.fn();
const mockGroupFindById = jest.fn();
const mockGetOAuthToken = jest.fn();
const mockResolveUserSession = jest.fn();

jest.mock('../../src/services/mcpService.js', () => ({
  getServersInfo: jest.fn(async () => []),
}));

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: () => ({
    get: (...args: unknown[]) => mockSystemConfigGet(...args),
  }),
  getServerDao: () => ({
    findAll: (...args: unknown[]) => mockServerFindAll(...args),
  }),
  getGroupDao: () => ({
    findByName: (...args: unknown[]) => mockGroupFindByName(...args),
    findById: (...args: unknown[]) => mockGroupFindById(...args),
  }),
}));

jest.mock('../../src/services/oauthServerService.js', () => ({
  isOAuthServerEnabled: () => true,
}));

jest.mock('../../src/models/OAuth.js', () => ({
  getToken: (...args: unknown[]) => mockGetOAuthToken(...args),
}));

jest.mock('../../src/utils/userSession.js', () => ({
  resolveUserSession: (...args: unknown[]) => mockResolveUserSession(...args),
}));

describe('Authorization PEP route parity & SPI integration', () => {
  const cleanups: Array<() => void> = [];
  const tools: Tool[] = [
    { name: 'github-list_issues', description: 'List issues', inputSchema: { type: 'object' } },
    { name: 'github-delete_repo', description: 'Delete repo', inputSchema: { type: 'object' } },
  ];
  const teamGroup: IGroup = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'team-a',
    servers: ['github'],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSystemConfigGet.mockResolvedValue({ toolPolicies: [] });
    mockServerFindAll.mockResolvedValue([
      {
        id: 'srv-github-uuid',
        name: 'github',
        owner: 'admin',
        visibility: 'public',
      },
    ]);
    mockGroupFindByName.mockResolvedValue(teamGroup);
    mockGroupFindById.mockResolvedValue(teamGroup);
    RequestContextService.getInstance().clearRequestContext();
    UserContextService.getInstance().clearCurrentUser();
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    RequestContextService.getInstance().clearRequestContext();
    UserContextService.getInstance().clearCurrentUser();
  });

  it('activates custom SPI evaluators even when toolPolicies is empty and enforces parity across MCP and OpenAPI', async () => {
    const seenRequests: AuthorizationRequest[] = [];
    cleanups.push(
      registerAuthorizationEvaluator({
        id: 'scoped-rbac-test',
        applies: () => true,
        evaluate: async (req) => {
          seenRequests.push(req);
          // Only allow read-only tool `list_issues` inside team-a group for team-a members.
          const isTeamAMember = req.subject.principal?.userGroups.includes('team-a') ?? false;
          const inTeamAGroup = req.context.routeGroupId === teamGroup.id;
          const allowedTool =
            req.context.potential === true || req.resource.name === 'list_issues';
          const allowed = isTeamAMember && inTeamAGroup && allowedTool;
          return {
            allowed,
            effect: allowed ? 'allow' : 'deny',
            reason: allowed ? 'rbac-group-allow' : 'rbac-group-deny',
            mode: 'managed',
          };
        },
        evaluateBatch: async (reqs) => {
          seenRequests.push(...reqs);
          return reqs.map((req) => {
            const isTeamAMember = req.subject.principal?.userGroups.includes('team-a') ?? false;
            const inTeamAGroup = req.context.routeGroupId === teamGroup.id;
            const allowedTool = req.resource.name === 'list_issues';
            const allowed = isTeamAMember && inTeamAGroup && allowedTool;
            return {
              allowed,
              effect: allowed ? 'allow' : 'deny',
              reason: allowed ? 'rbac-group-allow' : 'rbac-group-deny',
              mode: 'managed',
            };
          });
        },
      }),
    );

    const rcs = RequestContextService.getInstance();
    const ucs = UserContextService.getInstance();
    const alice = {
      id: 'user-alice-uuid',
      username: 'alice',
      password: '',
      isAdmin: false,
      userGroups: ['team-a'],
    };

    await ucs.runWithContext(async () => {
      // 1. MCP Group route (/mcp/team-a)
      await rcs.runWithCustomRequestContext({ headers: {} }, async () => {
        rcs.setAuthMethod('oauth_server');
        rcs.setVerifiedActor({ type: 'oauth_client', id: 'claude-desktop', scopes: ['mcp:tools'] });

        const mcpGroupPolicy = await getToolPolicy('team-a');
        expect(mcpGroupPolicy.active).toBe(true);
        expect(mcpGroupPolicy.groupId).toBe(teamGroup.id);

        const visible = await mcpGroupPolicy.filterToolsAsync('github', tools);
        expect(visible.map((t) => t.name)).toEqual(['github-list_issues']);

        expect(
          (await mcpGroupPolicy.authorizeAsync('github', 'list_issues', false, 'tool.invoke'))
            .decision,
        ).toBe('allow');
        expect(
          (await mcpGroupPolicy.authorizeAsync('github', 'delete_repo', false, 'tool.invoke'))
            .decision,
        ).toBe('deny');
      });

      // 2. MCP Direct server route (/mcp/github) — group-scoped grant must NOT leak!
      await rcs.runWithCustomRequestContext({ headers: {} }, async () => {
        mockGroupFindByName.mockResolvedValueOnce(null);
        const directPolicy = await getToolPolicy('github');
        expect(directPolicy.active).toBe(true);
        expect(directPolicy.groupId).toBeUndefined();
        expect(
          (await directPolicy.authorizeAsync('github', 'list_issues', false, 'tool.invoke'))
            .decision,
        ).toBe('deny');
      });

      // 3. Scoped OpenAPI route (/openapi/team-a/openapi.json) — exact parity with MCP Group
      await rcs.runWithCustomRequestContext({ headers: {} }, async () => {
        rcs.setRouteKind('openapi_scoped');
        const openApiPolicy = await getToolPolicy(undefined, teamGroup.id, {
          routeKind: 'openapi_scoped',
        });
        const scopedTools = await getScopedOpenAPIToolsAsync(
          {
            serverNames: new Set(['github']),
            group: teamGroup,
            routeName: 'team-a',
            policy: openApiPolicy,
          },
          'github',
          tools,
        );
        expect(scopedTools.map((t) => t.name)).toEqual(['github-list_issues']);
      });

      // 4. Smart routing ($smart/team-a) passes routeKind='mcp_smart' consistently
      await rcs.runWithCustomRequestContext({ headers: {} }, async () => {
        const smartPolicy = await getToolPolicy('$smart/team-a', undefined, {
          routeKind: 'mcp_smart',
        });
        expect(
          (await smartPolicy.authorizeAsync('github', 'list_issues', false, 'tool.discover'))
            .decision,
        ).toBe('allow');
      });
    }, alice);

    // Verify canonical fields flowed into the evaluator across routes
    expect(seenRequests.some((r) => r.context.routeKind === 'mcp_group')).toBe(true);
    expect(seenRequests.some((r) => r.context.routeKind === 'mcp_server')).toBe(true);
    expect(seenRequests.some((r) => r.context.routeKind === 'openapi_scoped')).toBe(true);
    expect(seenRequests.some((r) => r.context.routeKind === 'mcp_smart')).toBe(true);
    expect(
      seenRequests.every(
        (r) =>
          r.subject.principal?.userId === 'user-alice-uuid' &&
          r.resource.serverId === 'srv-github-uuid' &&
          (r.resource.type !== 'tool' || r.resource.id === undefined),
      ),
    ).toBe(true);
    expect(seenRequests.some((r) => r.subject.actor?.id === 'claude-desktop')).toBe(true);
  });

  it('preserves 100% legacy toolPolicies fail-closed parity when no custom evaluator is registered', async () => {
    mockSystemConfigGet.mockResolvedValue({
      toolPolicies: [
        {
          id: 'allow-read-in-group',
          effect: 'allow',
          username: 'alice',
          groupId: teamGroup.id,
          serverId: 'srv-github-uuid',
          tool: 'list_issues',
        },
      ],
    });

    const rcs = RequestContextService.getInstance();
    const ucs = UserContextService.getInstance();
    const alice = { id: 'u-1', username: 'alice', password: '', isAdmin: false };

    await ucs.runWithContext(async () => {
      await rcs.runWithCustomRequestContext({ headers: {} }, async () => {
        const mcpPolicy = await getToolPolicy('team-a');
        const openApiPolicy = await getToolPolicy(undefined, teamGroup.id, {
          routeKind: 'openapi_scoped',
        });

        expect((await mcpPolicy.filterToolsAsync('github', tools)).map((t) => t.name)).toEqual([
          'github-list_issues',
        ]);
        expect(
          (
            await getScopedOpenAPIToolsAsync(
              {
                serverNames: new Set(['github']),
                group: teamGroup,
                routeName: 'team-a',
                policy: openApiPolicy,
              },
              'github',
              tools,
            )
          ).map((t) => t.name),
        ).toEqual(['github-list_issues']);
        expect((await mcpPolicy.authorizeAsync('github', 'delete_repo')).decision).toBe('deny');
      });
    }, alice);

    // DB failure continues to fail closed (throws from getSystemConfigDao().get({ failClosed: true }))
    mockSystemConfigGet.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(getToolPolicy('team-a')).rejects.toThrow('database unavailable');
  });

  it('extracts verified oauth_client actor from stored OAuth bearer tokens', async () => {
    mockGetOAuthToken.mockResolvedValue({
      accessToken: 'tok-secret-123',
      username: 'alice',
      clientId: 'oauth-app-9',
      scope: 'mcp:read mcp:invoke',
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
    });
    mockResolveUserSession.mockResolvedValue({
      id: 'user-alice-uuid',
      username: 'alice',
      isAdmin: false,
      allowStdioInstall: true,
      userGroups: ['team-a'],
    });

    const resolved = await resolveOAuthAuthFromToken('tok-secret-123');
    expect(resolved).toEqual({
      user: {
        id: 'user-alice-uuid',
        username: 'alice',
        password: '',
        isAdmin: false,
        allowStdioInstall: true,
        userGroups: ['team-a'],
      },
      actor: {
        type: 'oauth_client',
        id: 'oauth-app-9',
        scopes: ['mcp:read', 'mcp:invoke'],
      },
    });
  });

  it('propagates dashboard authMethod, verifiedActor, bearerKey, and routeKind in userContextMiddleware without leaking across requests', async () => {
    const rcs = RequestContextService.getInstance();
    let capturedInside: {
      authMethod?: string;
      actorId?: string;
      keyId?: string;
      routeKind?: string;
      username?: string;
    } = {};

    const req = {
      headers: {},
      user: { id: 'u-1', username: 'alice', isAdmin: false },
      authVia: 'forward-auth',
      verifiedActor: {
        type: 'oidc_client' as const,
        id: 'gateway-client',
        issuer: 'https://idp.example.com',
      },
      bearerKey: { id: 'key-1', name: 'System Key', kind: 'system' as const },
    } as unknown as Request;

    await rcs.runWithRequestContext(req, async () => {
      await new Promise<void>((resolve, reject) => {
        void userContextMiddleware(req, {} as Response, (err?: unknown) => {
          if (err) {
            reject(err);
            return;
          }
          capturedInside = {
            authMethod: rcs.getAuthMethod(),
            actorId: rcs.getVerifiedActor()?.id,
            keyId: rcs.getBearerKeyContext().keyId,
            routeKind: rcs.getRouteKind(),
            username: UserContextService.getInstance().getCurrentUser()?.username,
          };
          resolve();
        });
      });
    });

    expect(capturedInside).toEqual({
      authMethod: 'forward_auth',
      actorId: 'gateway-client',
      keyId: 'key-1',
      routeKind: 'dashboard_api',
      username: 'alice',
    });
    expect(rcs.getRequestContext()).toBeNull();
  });
});
