import type { ServerConfig, ServerInfo } from '../../src/types/index.js';

const readUpstreamEventCatalog = jest.fn();
jest.mock('../../src/services/mcpSkills.js', () => ({
  SKILLS_EXTENSION_ID: 'io.modelcontextprotocol/skills',
}));
jest.mock('../../src/services/mcpEventsService.js', () => ({
  EVENTS_EXTENSION_ID: 'io.modelcontextprotocol/events',
  readUpstreamEventCatalog: (...args: unknown[]) => readUpstreamEventCatalog(...args),
}));

import {
  refreshUpstreamCapabilityCatalogs,
  summarizeUpstreamCapabilities,
} from '../../src/services/upstreamCapabilities.js';
import { MCPHUB_INSTANCE_CAPABILITIES } from '../../src/utils/mcpHubIdentity.js';

const SKILLS = 'io.modelcontextprotocol/skills';
const EVENTS = 'io.modelcontextprotocol/events';
const UI = 'io.modelcontextprotocol/ui';
const APP_MIME = 'text/html;profile=mcp-app';

describe('summarizeUpstreamCapabilities', () => {
  it('returns undefined when no displayable extension is declared', () => {
    expect(summarizeUpstreamCapabilities(undefined)).toBeUndefined();
    expect(summarizeUpstreamCapabilities({})).toBeUndefined();
    expect(summarizeUpstreamCapabilities({ tools: {}, resources: {} })).toBeUndefined();
  });

  it('shows Tasks only for a valid extension, including a Tasks-only server', () => {
    const summary = (value: unknown) =>
      summarizeUpstreamCapabilities({ extensions: { 'io.modelcontextprotocol/tasks': value } });
    expect(summary({})).toEqual({ tasks: true });
    expect(summary(null)).toBeUndefined();
    expect(summary([])).toBeUndefined();
    expect(summarizeUpstreamCapabilities({ tasks: {} })).toBeUndefined();
  });

  it('detects skills, events and apps declarations', () => {
    expect(
      summarizeUpstreamCapabilities({
        resources: {},
        extensions: {
          [SKILLS]: {},
          [EVENTS]: {},
          [UI]: { mimeTypes: [APP_MIME] },
        },
      }),
    ).toEqual({ skills: true, events: true, apps: true });
  });

  it('requires an object-valued skills extension but only presence for events', () => {
    expect(summarizeUpstreamCapabilities({ extensions: { [SKILLS]: null } })).toBeUndefined();
    expect(summarizeUpstreamCapabilities({ extensions: { [EVENTS]: {} } })).toEqual({
      events: true,
    });
  });

  it('recognizes apps under experimental capabilities', () => {
    expect(
      summarizeUpstreamCapabilities({
        experimental: { [UI]: { mimeTypes: [APP_MIME] } },
      }),
    ).toEqual({ apps: true });
  });
});

const skillEntry = (name: string) => ({
  uri: `skill://${name}/SKILL.md`,
  frontmatter: { name, description: `${name} description` },
});

const makeInfo = (overrides: {
  config?: Partial<ServerConfig>;
  capabilities?: Record<string, unknown>;
  era?: string;
  request?: (req: { method: string }) => Promise<unknown>;
  status?: ServerInfo['status'];
}): ServerInfo => {
  const client = {
    getProtocolEra: () => overrides.era ?? 'modern',
    getServerCapabilities: () => overrides.capabilities ?? {},
    request: jest.fn(overrides.request ?? (async () => ({ skills: [] }))),
  };
  return {
    name: 'demo',
    status: overrides.status ?? 'connected',
    error: null,
    tools: [],
    prompts: [],
    resources: [],
    createTime: Date.now(),
    client: client as unknown as ServerInfo['client'],
    config: {
      id: 'demo-id',
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      ...overrides.config,
    } as ServerConfig,
  };
};

const catalogCapabilities = {
  resources: {},
  extensions: { [SKILLS]: {}, [EVENTS]: {} },
};

describe('refreshUpstreamCapabilityCatalogs', () => {
  beforeEach(() => {
    readUpstreamEventCatalog.mockReset();
    readUpstreamEventCatalog.mockResolvedValue([
      { name: 'pr.opened', delivery: ['push'], description: 'New pull request' },
    ]);
  });

  it('lists skills across pages, caches disabled manifests and reads the event catalog', async () => {
    const info = makeInfo({
      capabilities: catalogCapabilities,
      config: { resources: { 'skill://hidden/SKILL.md': { enabled: false } } },
    });
    // First page carries a disabled manifest; the second page ends the catalog.
    // Disabled manifests stay cached: visibility is applied at projection time
    // so a later toggle is reflected without reconnecting.
    (info.client!.request as jest.Mock)
      .mockResolvedValueOnce({
        skills: [skillEntry('review'), skillEntry('hidden')],
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({ skills: [skillEntry('release')] });

    await refreshUpstreamCapabilityCatalogs(info);

    expect(info.upstreamSkills).toEqual([
      { uri: 'skill://review/SKILL.md', name: 'review', description: 'review description' },
      { uri: 'skill://hidden/SKILL.md', name: 'hidden', description: 'hidden description' },
      { uri: 'skill://release/SKILL.md', name: 'release', description: 'release description' },
    ]);
    expect(info.upstreamEvents).toEqual([
      { name: 'pr.opened', delivery: ['push'], description: 'New pull request' },
    ]);
    expect(info.client!.request).toHaveBeenCalledTimes(2);
  });

  it('caps both catalogs at the entry limit', async () => {
    const info = makeInfo({ capabilities: catalogCapabilities });
    (info.client!.request as jest.Mock).mockResolvedValueOnce({
      skills: Array.from({ length: 250 }, (_, i) => skillEntry(`s${i}`)),
    });
    readUpstreamEventCatalog.mockResolvedValueOnce(
      Array.from({ length: 250 }, (_, i) => ({ name: `e${i}`, delivery: [] })),
    );

    await refreshUpstreamCapabilityCatalogs(info);

    expect(info.upstreamSkills).toHaveLength(200);
    expect(info.upstreamEvents).toHaveLength(200);
  });

  it.each([
    { label: 'legacy era', overrides: { era: 'legacy' } },
    { label: 'disconnected', overrides: { status: 'disconnected' as const } },
    { label: 'pass-through headers', overrides: { config: { passthroughHeaders: ['X-Key'] } } },
    { label: 'per-session client', overrides: { config: { perSessionClient: true } } },
    {
      label: 'personal credentials',
      overrides: { config: { credentialTemplate: [{ target: 'headers' as const, name: 'key' }] } },
    },
  ])('clears catalogs and issues no requests for $label', async ({ overrides }) => {
    const info = makeInfo({ capabilities: catalogCapabilities, ...overrides });
    info.upstreamSkills = [{ uri: 'skill://stale/SKILL.md', name: 'stale' }];
    info.upstreamEvents = [{ name: 'stale', delivery: [] }];

    await refreshUpstreamCapabilityCatalogs(info);

    expect(info.upstreamSkills).toBeUndefined();
    expect(info.upstreamEvents).toBeUndefined();
    expect(info.client!.request).not.toHaveBeenCalled();
    expect(readUpstreamEventCatalog).not.toHaveBeenCalled();
  });

  it('clears catalogs for a hub self-connection', async () => {
    const info = makeInfo({
      capabilities: {
        ...catalogCapabilities,
        experimental: MCPHUB_INSTANCE_CAPABILITIES.experimental,
      },
    });
    await refreshUpstreamCapabilityCatalogs(info);
    expect(info.upstreamSkills).toBeUndefined();
    expect(info.upstreamEvents).toBeUndefined();
    expect(info.client!.request).not.toHaveBeenCalled();
  });

  it('skips skills when proxySkills is off but still reads events', async () => {
    const info = makeInfo({
      capabilities: catalogCapabilities,
      config: { proxySkills: false },
    });
    await refreshUpstreamCapabilityCatalogs(info);
    expect(info.upstreamSkills).toBeUndefined();
    expect(info.client!.request).not.toHaveBeenCalled();
    expect(info.upstreamEvents).toHaveLength(1);
  });

  it('lists skills of a STDIO server', async () => {
    const info = makeInfo({
      capabilities: catalogCapabilities,
      config: { type: 'stdio', url: undefined, command: 'node' },
      request: async () => ({ skills: [skillEntry('review')] }),
    });
    await refreshUpstreamCapabilityCatalogs(info);
    expect(info.upstreamSkills).toHaveLength(1);
  });

  it.each<Partial<ServerConfig>>([
    { type: 'sse' },
    { type: 'stdio', url: undefined, command: 'node', startOnDemand: true },
  ])('skips skills for %j', async (config) => {
    const info = makeInfo({ capabilities: catalogCapabilities, config });
    await refreshUpstreamCapabilityCatalogs(info);
    expect(info.upstreamSkills).toBeUndefined();
    expect(info.upstreamEvents).toHaveLength(1);
  });

  it('keeps events when the skills listing fails', async () => {
    const info = makeInfo({
      capabilities: catalogCapabilities,
      request: async () => {
        throw new Error('upstream refused');
      },
    });
    await refreshUpstreamCapabilityCatalogs(info);
    expect(info.upstreamSkills).toBeUndefined();
    expect(info.upstreamEvents).toHaveLength(1);
  });

  it('does not publish results after the runtime was replaced', async () => {
    const info = makeInfo({ capabilities: catalogCapabilities });
    const originalClient = info.client;
    (info.client!.request as jest.Mock).mockImplementation(async () => {
      info.client = { ...originalClient } as ServerInfo['client'];
      return { skills: [skillEntry('review')] };
    });
    await refreshUpstreamCapabilityCatalogs(info);
    expect(info.upstreamSkills).toBeUndefined();
    expect(info.upstreamEvents).toBeUndefined();
  });
});
