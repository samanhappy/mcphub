import { describe, expect, it } from '@jest/globals';
import type { ServerInfo, Tool } from '../../src/types/index.js';
import {
  evaluateRouteServer,
  resolveRouteCallTarget,
  normalizeToolForComparison,
  compareMemberAgainstPrimary,
} from '../../src/services/routeServerService.js';

const makeTool = (
  serverName: string,
  rawName: string,
  overrides: Partial<Tool> = {},
): Tool => ({
  name: `${serverName}-${rawName}`,
  description: `Description for ${rawName}`,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      limit: { type: 'number' },
    },
    required: ['query'],
  },
  ...overrides,
});

const makeUpstreamServer = (
  name: string,
  overrides: Partial<ServerInfo> = {},
): ServerInfo => ({
  name,
  serverInfoName: 'onec-data-mcp',
  version: '1.2.0',
  status: 'connected',
  error: null,
  tools: [
    makeTool(name, 'execute_query'),
    makeTool(name, 'validate_query'),
  ],
  prompts: [],
  resources: [],
  createTime: Date.now(),
  enabled: true,
  config: {
    type: 'streamable-http',
    url: `http://127.0.0.1:8080/${name}`,
  },
  ...overrides,
});

const makeRouteServer = (
  name = 'data_onec',
  overrides: Partial<NonNullable<ServerInfo['config']>['route']> = {},
): ServerInfo => ({
  name,
  status: 'disconnected',
  error: null,
  tools: [],
  prompts: [],
  resources: [],
  createTime: Date.now(),
  enabled: true,
  config: {
    type: 'route',
    route: {
      primary: 'data_rt_test',
      requireIdentical: true,
      members: {
        rt_test: 'data_rt_test',
        ut: 'data_ut',
        ut_bad: 'data_ut_bad',
      },
      ...overrides,
    },
  },
});

describe('routeServerService', () => {
  it('normalizes tools deterministically regardless of schema property order', () => {
    const a = normalizeToolForComparison(
      makeTool('srv_a', 'execute_query', {
        inputSchema: { required: ['query'], properties: { limit: { type: 'number' }, query: { type: 'string' } }, type: 'object' },
      }),
      'srv_a',
    );
    const b = normalizeToolForComparison(
      makeTool('srv_b', 'execute_query', {
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
      }),
      'srv_b',
    );

    expect(a).toEqual(b);
    expect(a.name).toBe('execute_query');
  });

  it('marks identical members as ok and exposes primary tools under route prefix', () => {
    const primary = makeUpstreamServer('data_rt_test');
    const ut = makeUpstreamServer('data_ut', {
      // Reversed tool order & schema keys must still match
      tools: [
        makeTool('data_ut', 'validate_query'),
        makeTool('data_ut', 'execute_query', {
          inputSchema: { required: ['query'], type: 'object', properties: { limit: { type: 'number' }, query: { type: 'string' } } },
        }),
      ],
    });
    const route = makeRouteServer('data_onec', {
      members: { rt_test: 'data_rt_test', ut: 'data_ut' },
    });

    const status = evaluateRouteServer(route, [primary, ut, route]);

    expect(status.status).toBe('ok');
    expect(status.primary).toBe('data_rt_test');
    expect(status.primarySynonym).toBe('rt_test');
    expect(status.members).toHaveLength(2);
    expect(status.members.every((m) => m.status === 'ok')).toBe(true);
    expect(route.status).toBe('connected');
    expect(route.tools.map((t) => t.name)).toEqual([
      'data_onec-execute_query',
      'data_onec-validate_query',
    ]);
  });

  it('reports specific mismatch diagnostics for version, serverInfo.name, missing/extra tools, and schema diffs', () => {
    const primary = makeUpstreamServer('data_rt_test');

    expect(
      compareMemberAgainstPrimary(
        primary,
        makeUpstreamServer('data_ut', { version: '2.0.0' }),
        true,
      ),
    ).toMatchObject({ status: 'error', reason: expect.stringContaining('Version mismatch') });

    expect(
      compareMemberAgainstPrimary(
        primary,
        makeUpstreamServer('data_ut', { serverInfoName: 'other-mcp' }),
        true,
      ),
    ).toMatchObject({ status: 'error', reason: expect.stringContaining('serverInfo.name') });

    expect(
      compareMemberAgainstPrimary(
        primary,
        makeUpstreamServer('data_ut', {
          tools: [makeTool('data_ut', 'execute_query'), makeTool('data_ut', 'extra_tool')],
        }),
        true,
      ),
    ).toMatchObject({
      status: 'error',
      reason: expect.stringMatching(/missing.*validate_query.*extra.*extra_tool/i),
    });

    expect(
      compareMemberAgainstPrimary(
        primary,
        makeUpstreamServer('data_ut', {
          tools: [
            makeTool('data_ut', 'execute_query', { description: 'Different description' }),
            makeTool('data_ut', 'validate_query'),
          ],
        }),
        true,
      ),
    ).toMatchObject({
      status: 'error',
      reason: expect.stringContaining('execute_query'),
    });
  });

  it('fails closed when primary is unavailable and recovers after primary reconnects', () => {
    const primary = makeUpstreamServer('data_rt_test', {
      status: 'disconnected',
      error: 'ECONNREFUSED',
    });
    const ut = makeUpstreamServer('data_ut');
    const route = makeRouteServer('data_onec', {
      members: { rt_test: 'data_rt_test', ut: 'data_ut' },
    });

    const failedStatus = evaluateRouteServer(route, [primary, ut, route]);
    expect(failedStatus.status).toBe('error');
    expect(failedStatus.reason).toContain('data_rt_test');
    expect(route.status).toBe('disconnected');
    expect(route.tools).toEqual([]);
    expect(failedStatus.members.find((m) => m.synonym === 'ut')?.status).toBe('error');

    // Primary recovers
    primary.status = 'connected';
    primary.error = null;
    const recoveredStatus = evaluateRouteServer(route, [primary, ut, route]);
    expect(recoveredStatus.status).toBe('ok');
    expect(route.status).toBe('connected');
    expect(route.tools).toHaveLength(2);
    expect(recoveredStatus.members.find((m) => m.synonym === 'ut')?.status).toBe('ok');
  });

  it('resolves X-MCP-Route header, enforces defaultRoute if configured, and filters diagnostics by visibility', () => {
    const primary = makeUpstreamServer('data_rt_test');
    const ut = makeUpstreamServer('data_ut');
    const utBad = makeUpstreamServer('data_ut_bad', { version: '9.9.9' });
    const route = makeRouteServer('data_onec');

    evaluateRouteServer(route, [primary, ut, utBad, route]);

    const visibleMap = new Map<string, ServerInfo>([
      ['data_rt_test', primary],
      ['data_ut', ut],
      // data_ut_bad intentionally NOT visible to this caller
    ]);
    const getVisible = (name: string) => visibleMap.get(name);

    // Valid selection
    const okRes = resolveRouteCallTarget(route, 'ut', getVisible);
    expect(okRes).toEqual({ ok: true, synonym: 'ut', serverInfo: ut });

    // Missing header without defaultRoute -> actionable error listing only visible members
    const missingRes = resolveRouteCallTarget(route, undefined, getVisible);
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.message).toContain('X-MCP-Route');
      expect(missingRes.message).toContain('rt_test');
      expect(missingRes.message).toContain('ut');
      expect(missingRes.message).not.toContain('ut_bad');
      expect(missingRes.message).not.toContain('data_ut_bad');
    }

    // Requesting an unauthorized/invisible member -> treated as unknown, never leaks it
    const invisibleRes = resolveRouteCallTarget(route, 'ut_bad', getVisible);
    expect(invisibleRes.ok).toBe(false);
    if (!invisibleRes.ok) {
      expect(invisibleRes.message).not.toContain('9.9.9');
    }

    // When ut_bad IS visible -> returns its diagnostic reason
    visibleMap.set('data_ut_bad', utBad);
    const badRes = resolveRouteCallTarget(route, 'ut_bad', getVisible);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.message).toContain('Version mismatch');
    }

    // Explicit defaultRoute works when header is omitted
    route.config!.route!.defaultRoute = 'rt_test';
    evaluateRouteServer(route, [primary, ut, utBad, route]);
    const defaultRes = resolveRouteCallTarget(route, undefined, getVisible);
    expect(defaultRes).toEqual({ ok: true, synonym: 'rt_test', serverInfo: primary });
  });

  it('fails closed when primary or member is not accessible to the route owner', () => {
    const primary = makeUpstreamServer('data_rt_test');
    const ut = makeUpstreamServer('data_ut');
    const route = makeRouteServer('data_onec', {
      members: { rt_test: 'data_rt_test', ut: 'data_ut' },
    });

    // Primary inaccessible -> whole route fails closed with no tools exposed
    const blockedPrimary = evaluateRouteServer(
      route,
      [primary, ut, route],
      new Date(),
      (member) => member.name !== 'data_rt_test',
    );
    expect(blockedPrimary.status).toBe('error');
    expect(blockedPrimary.reason).toContain('not accessible');
    expect(route.tools).toEqual([]);

    // Non-primary member inaccessible -> member marked unavailable without leaking details
    const blockedMember = evaluateRouteServer(
      route,
      [primary, ut, route],
      new Date(),
      (member) => member.name !== 'data_ut',
    );
    expect(blockedMember.status).toBe('ok');
    expect(blockedMember.members.find((m) => m.synonym === 'ut')).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('not accessible'),
    });
  });

  it('never exposes raw upstream errors, and names the primary only to callers who can see it', () => {
    const primary = makeUpstreamServer('data_rt_test', {
      status: 'disconnected',
      error: 'connect ECONNREFUSED db.internal:5432',
    });
    const ut = makeUpstreamServer('data_ut', { status: 'disconnected', error: 'token=abc' });
    const route = makeRouteServer('data_onec', {
      members: { rt_test: 'data_rt_test', ut: 'data_ut' },
    });
    const status = evaluateRouteServer(route, [primary, ut, route]);
    expect(JSON.stringify(status)).not.toMatch(/db\.internal|token=abc/);

    const visible = resolveRouteCallTarget(route, 'ut', () => primary);
    expect(visible).toMatchObject({ ok: false, message: expect.stringContaining('data_rt_test') });
    const hidden = resolveRouteCallTarget(route, 'ut', () => undefined);
    expect(hidden).toMatchObject({ ok: false, message: expect.not.stringContaining('data_rt') });
  });

  it('accepts sleeping on-demand members with cached tools, but not undiscovered ones', () => {
    const asleep = { type: 'stdio' as const, command: 'node', startOnDemand: true };
    const primary = makeUpstreamServer('data_rt_test', { status: 'disconnected', config: asleep });
    const ut = makeUpstreamServer('data_ut', { status: 'disconnected', config: asleep });
    const route = makeRouteServer('data_onec', {
      members: { rt_test: 'data_rt_test', ut: 'data_ut' },
    });
    expect(evaluateRouteServer(route, [primary, ut, route]).status).toBe('ok');
    expect(resolveRouteCallTarget(route, 'ut', () => ut)).toMatchObject({ ok: true });

    ut.version = '9.9.9';
    expect(evaluateRouteServer(route, [primary, ut, route]).members[1].status).toBe('error');

    primary.tools = [];
    expect(evaluateRouteServer(route, [primary, ut, route]).status).toBe('error');
  });
});
