import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));

jest.mock('../../frontend/src/contexts/AuthContext', () => ({
  useAuth: () => ({ auth: { user: { username: 'admin', isAdmin: true } } }),
}));

jest.mock('../../frontend/src/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: jest.fn() }),
}));

jest.mock('../../frontend/src/hooks/useSettingsData', () => ({
  useRuntimeSettings: () => ({
    installConfig: { baseUrl: 'https://hub.example.com' },
    nameSeparator: '-',
    routingConfig: { enableGroupNameRoute: true, enableBearerAuth: false },
    oauthServerConfig: {},
  }),
}));

import GroupCard from '../../frontend/src/components/GroupCard';
import type { Group, Server } from '../../frontend/src/types';

describe('GroupCard 4-layer MCP 2026 IA', () => {
  const servers: Server[] = [
    {
      name: 'alpha',
      status: 'connected',
      enabled: true,
      tools: [
        { name: 'alpha-list', description: 'List', inputSchema: {} },
        { name: 'alpha-delete', description: 'Delete', inputSchema: {} },
      ],
      prompts: [{ name: 'alpha-review', description: 'Review' }],
      resources: [{ uri: 'k8s://overview', name: 'Overview' }],
      upstreamSkills: [{ uri: 'skill://alpha/deploy/SKILL.md', name: 'deploy', description: 'Deploy' }],
      capabilitySummary: { apps: true, tasks: true, events: true, skills: true },
    },
    {
      name: 'disabled-srv',
      status: 'disconnected',
      enabled: false,
      tools: [],
    },
    {
      name: 'offline-srv',
      status: 'disconnected',
      enabled: true,
      tools: [],
    },
  ];

  const group: Group = {
    id: 'grp-1',
    name: 'dev-workbench',
    description: 'Dev group',
    instructions: 'Use read-only tools first.',
    visibility: 'group',
    owner: 'admin',
    skillsDelivery: 'native',
    servers: [
      {
        name: 'alpha',
        alias: 'alpha-prod',
        tools: ['list'],
        prompts: 'all',
        resources: 'all',
      },
      { name: 'disabled-srv', tools: 'all', prompts: 'all', resources: 'all' },
      { name: 'offline-srv', tools: 'all', prompts: 'all', resources: 'all' },
    ],
  };

  it('renders unified core totals, read-only extension badges, distinct server states, and standalone client config action', () => {
    const html = renderToStaticMarkup(
      React.createElement(GroupCard, {
        group,
        pluginName: 'dev-workbench',
        servers,
        onEdit: jest.fn(),
        onDelete: jest.fn(),
        prompts: [
          { id: 'bp-1', name: 'builtin-p', groupIds: ['grp-1'], enabled: true },
          { id: 'bp-2', name: 'paused-p', groupIds: ['grp-1'], enabled: false },
        ],
        resources: [{ id: 'br-1', name: 'builtin-r', uri: 'mcphub://r', groupIds: ['grp-1'], enabled: true }],
        skills: [
          {
            id: 'sk-1',
            name: 'release',
            description: 'Release',
            enabled: true,
            global: false,
            groupIds: ['grp-1'],
            version: '1',
            owner: 'admin',
            visibility: 'private',
          } as never,
        ],
        cost: {
          id: 'grp-1',
          direct: { exposed: 500, gross: 700 },
          smartRouting: { base: 400, progressiveDisclosure: 350 },
          connectedCount: 1,
          totalCount: 3,
        } as never,
      }),
    ).replace(/&quot;/g, '"');

    // Layer 1: Instructions cue & standalone Client Config button
    expect(html).toContain('groups.instructionsBadge');
    expect(html).toContain('aria-label="clientConfig.menuItem"');

    // Layer 2: Unified Core totals (1 tool, 2 prompts, 2 resources, 2 skills = 1 upstream + 1 built-in)
    expect(html).toContain('>2</strong><span class="lowercase text-[var(--hub-ink-2)]">groups.promptsCountLabel:{"count":2}');
    expect(html).toContain('>2</strong><span class="lowercase text-[var(--hub-ink-2)]">groups.resourcesCountLabel:{"count":2}');
    expect(html).toContain('>2</strong><span class="lowercase text-[var(--hub-ink-2)]">groups.skillsCountLabel:{"count":2}');
    expect(html).toContain('groups.pausedCount:{"count":1}');
    expect(html).toContain('groups.sourceBreakdown:{"upstream":1,"builtin":1}');
    expect(html).toContain('groups.builtinSource');

    // Layer 2: Read-only compact icon MCP 2026 extension badges (Apps, Tasks, Events)
    expect(html).toContain('aria-label="server.mcpApp"');
    expect(html).toContain('aria-label="server.tasksCapability"');
    expect(html).toContain('aria-label="server.eventsCapability"');

    // Layer 3: Distinct Disabled vs Offline states & alias
    expect(html).toContain('alpha-prod');
    expect(html).toContain('server.disabled');
    expect(html).toContain('status.offline');

    // Layer 4: Online ratio + token budget
    expect(html).toContain('groups.onlineRatio:{"online":1,"total":3}');
  });

  it('shows built-in source row when a group has no servers but has built-in resources', () => {
    const html = renderToStaticMarkup(
      React.createElement(GroupCard, {
        group: { ...group, servers: [], instructions: undefined, visibility: undefined },
        pluginName: 'dev-workbench',
        servers,
        onEdit: jest.fn(),
        onDelete: jest.fn(),
        resources: [{ id: 'br-1', name: 'builtin-r', uri: 'mcphub://r', groupIds: ['grp-1'], enabled: true }],
      }),
    );

    expect(html).toContain('groups.builtinSource');
    expect(html).toContain('groups.legacyVisibility');
  });

  it('shows empty capabilities notice when a group has neither servers nor built-ins/skills', () => {
    const html = renderToStaticMarkup(
      React.createElement(GroupCard, {
        group: { ...group, servers: [], instructions: undefined },
        pluginName: 'dev-workbench',
        servers,
        onEdit: jest.fn(),
        onDelete: jest.fn(),
      }),
    );

    expect(html).toContain('groups.noCapabilities');
  });
});
