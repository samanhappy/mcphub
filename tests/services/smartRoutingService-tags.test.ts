import { jest } from '@jest/globals';

const mockGetGroup = jest.fn();
const mockGetServerConfigsInGroup = jest.fn();
const mockGetServersInGroup = jest.fn();
const mockSearchToolsByVector = jest.fn();
const mockFindById = jest.fn();
const mockFindAllServers = jest.fn();
const mockGetPolicyConfig = jest.fn();
const mockGetSmartRoutingConfig = jest.fn();

jest.mock('../../src/services/groupService.js', () => ({
  getGroupServerExposedName: jest.fn(
    (serverConfig: any) => serverConfig.alias || serverConfig.name,
  ),
  getServerConfigsInGroup: mockGetServerConfigsInGroup,
  getServersInGroup: mockGetServersInGroup,
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: mockGetGroup,
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  searchToolsByVector: mockSearchToolsByVector,
}));

jest.mock('../../src/utils/smartRouting.js', () => ({
  getSmartRoutingConfig: mockGetSmartRoutingConfig,
}));

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: jest.fn(() => ({ get: mockGetPolicyConfig })),
  getGroupDao: jest.fn(() => ({ findByName: async () => ({ id: 'team-id' }) })),
  getServerDao: jest.fn(() => ({
    findAll: mockFindAllServers,
    findById: mockFindById,
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  getNameSeparator: jest.fn(() => '::'),
}));

import { findToolConfig } from '../../src/utils/toolConfig.js';
import {
  getSmartRoutingMetaToolDefinitions,
  getSmartRoutingMetaToolDefinitionsPair,
  getSmartRoutingTools,
  handleSearchToolsRequest,
  initSmartRoutingService,
} from '../../src/services/smartRoutingService.js';

const schema = (prop: string) => ({
  type: 'object',
  properties: { [prop]: { type: 'string' } },
});

const hit = (serverName: string, toolName: string, similarity = 0.8) => ({
  serverName,
  toolName,
  description: '',
  inputSchema: {},
  similarity,
  toolSimilarity: similarity,
  searchableText: toolName,
});

const parseSearchPayload = (result: any) => JSON.parse(result.content[0].text);

describe('smartRoutingService tag and server metadata filtering', () => {
  const crmTools = [
    { name: 'crm::create_lead', description: 'Create sales lead', inputSchema: schema('name') },
    { name: 'crm::list_deals', description: 'List deals', inputSchema: schema('stage') },
  ];
  const erpTools = [
    { name: 'erp::get_invoice', description: 'Get invoice', inputSchema: schema('id') },
  ];
  const plainTools = [{ name: 'plain::ping', description: 'Ping', inputSchema: schema('msg') }];

  let serverConfigs: Record<string, any>;
  let serversList: any[];
  let disabledToolNames: Set<string>;
  let mockFilterToolsByConfig: jest.Mock<any>;
  let mockFilterToolsByGroup: jest.Mock<any>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetGroup.mockReturnValue('$smart');
    mockGetPolicyConfig.mockResolvedValue({});
    mockGetSmartRoutingConfig.mockResolvedValue({ progressiveDisclosure: false });
    mockGetServersInGroup.mockResolvedValue([]);
    mockGetServerConfigsInGroup.mockResolvedValue([]);
    disabledToolNames = new Set();

    serverConfigs = {
      crm: {
        name: 'crm',
        id: 'crm-id',
        tags: ['Sales', 'CRM'],
        description: 'CRM system',
        tools: {},
      },
      erp: {
        name: 'erp',
        id: 'erp-id',
        tags: ['finance', 'ERP'],
        description: 'Finance ERP',
        tools: {},
      },
      plain: {
        name: 'plain',
        id: 'plain-id',
        tools: {},
      },
    };

    serversList = [
      {
        name: 'crm',
        status: 'connected',
        enabled: true,
        config: { description: 'CRM system', tags: ['Sales', 'CRM'] },
        tools: crmTools,
      },
      {
        name: 'erp',
        status: 'connected',
        enabled: true,
        config: { description: 'Finance ERP', tags: ['finance', 'ERP'] },
        tools: erpTools,
      },
      {
        name: 'plain',
        status: 'connected',
        enabled: true,
        config: {},
        tools: plainTools,
      },
    ];

    mockFindAllServers.mockImplementation(async () => Object.values(serverConfigs));
    mockFindById.mockImplementation(async (name: string) => serverConfigs[name] ?? null);
    mockSearchToolsByVector.mockResolvedValue([]);

    mockFilterToolsByConfig = jest.fn(
      async (serverName: string, tools: any[], preloadedServerConfig?: any) => {
        const effectiveConfig =
          preloadedServerConfig !== undefined ? preloadedServerConfig : serverConfigs[serverName];
        const serverTools = serversList.find((s) => s.name === serverName)?.tools ?? [];
        const runtimeNames = serverTools.map((t: any) => t.name);
        return tools.filter((t) => {
          if (disabledToolNames.has(t.name)) {
            return false;
          }
          const toolConfig = findToolConfig(effectiveConfig?.tools, serverName, t.name, runtimeNames);
          return toolConfig?.enabled !== false;
        });
      },
    );
    mockFilterToolsByGroup = jest.fn(async (_group: any, _serverName: string, tools: any[]) => tools);

    initSmartRoutingService(
      () => serversList,
      mockFilterToolsByConfig,
      mockFilterToolsByGroup,
    );
  });

  describe('discoverability in search_tools meta-tool definition', () => {
    it('adds tags and servers schema fields and Available tags summary', async () => {
      const { tools } = await getSmartRoutingTools('$smart');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;

      expect(searchTool.inputSchema.properties.tags).toEqual(
        expect.objectContaining({ type: 'array', items: { type: 'string' } }),
      );
      expect(searchTool.inputSchema.properties.servers).toEqual(
        expect.objectContaining({ type: 'array', items: { type: 'string' } }),
      );
      expect(searchTool.description).toContain('Available tags: CRM, ERP, finance, Sales');
    });

    it('omits Available tags line when no tags are configured (zero extra tokens)', async () => {
      serversList.forEach((s) => {
        s.config = {};
      });
      Object.values(serverConfigs).forEach((cfg) => {
        delete cfg.tags;
      });

      const tools = await getSmartRoutingMetaToolDefinitions('$smart', false);
      const searchTool = tools.find((t) => t.name === 'search_tools')!;

      expect(searchTool.description).not.toContain('Available tags:');
      expect(searchTool.description.endsWith('Available servers: crm, erp, plain')).toBe(true);
    });

    it('annotates server lines with tags in serverDescriptionMode=full', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue({
        progressiveDisclosure: false,
        serverDescriptionMode: 'full',
      });

      const { tools } = await getSmartRoutingTools('$smart');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;

      expect(searchTool.description).toContain('- crm [tags: Sales, CRM]: CRM system');
      expect(searchTool.description).toContain('- erp [tags: finance, ERP]: Finance ERP');
      expect(searchTool.description).toContain('\n- plain');
      expect(searchTool.description).not.toContain('plain [tags:');
    });

    it('enforces authorization and zero-leakage for disabled tools, group scopes, and toolPolicy', async () => {
      // Disable all CRM tools and deny ERP via toolPolicy; add a disabled tool tag on plain.
      disabledToolNames.add('crm::create_lead');
      disabledToolNames.add('crm::list_deals');
      disabledToolNames.add('plain::ping');
      serverConfigs.plain.tools = {
        'plain::ping': { enabled: false, tags: ['secret-disabled-tag'] },
      };
      mockGetPolicyConfig.mockResolvedValue({
        toolPolicies: [{ id: 'deny-erp', effect: 'deny', serverId: 'erp-id' }],
      });

      const { tools } = await getSmartRoutingTools('$smart');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;

      expect(searchTool.description).not.toContain('Available tags:');
      expect(searchTool.description).not.toContain('Sales');
      expect(searchTool.description).not.toContain('finance');
      expect(searchTool.description).not.toContain('secret-disabled-tag');
    });

    it('never leaks tags from servers outside a $smart/<group> scope', async () => {
      mockGetServersInGroup.mockResolvedValue(['crm']);
      mockGetServerConfigsInGroup.mockResolvedValue([{ name: 'crm', tools: 'all' }]);

      const { tools } = await getSmartRoutingTools('$smart/sales-only');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;

      expect(searchTool.description).toContain('Available tags: CRM, Sales');
      expect(searchTool.description).not.toContain('finance');
      expect(searchTool.description).not.toContain('ERP');
    });

    it('loads stored configs in a single findAll call and skips duplicate group policy checks on tools/list', async () => {
      await getSmartRoutingTools('$smart');

      expect(mockFindAllServers).toHaveBeenCalledTimes(1);
      expect(mockFindById).not.toHaveBeenCalled();
      expect(mockFilterToolsByConfig).toHaveBeenCalledWith(
        'crm',
        expect.any(Array),
        serverConfigs.crm,
      );
      expect(mockFilterToolsByGroup).toHaveBeenCalledWith(
        undefined,
        'crm',
        expect.any(Array),
        undefined,
        { skipPolicy: true },
      );
    });

    it('computes base and progressiveDisclosure meta-tools in a single scope pass via getSmartRoutingMetaToolDefinitionsPair', async () => {
      const pair = await getSmartRoutingMetaToolDefinitionsPair('$smart');

      expect(mockFindAllServers).toHaveBeenCalledTimes(1);
      expect(mockFindById).not.toHaveBeenCalled();
      expect(pair.base.map((t) => t.name)).toEqual(['search_tools', 'call_tool']);
      expect(pair.progressiveDisclosure.map((t) => t.name)).toEqual([
        'search_tools',
        'describe_tool',
        'call_tool',
      ]);
      expect(pair.base[0].description).toContain('Available tags: CRM, ERP, finance, Sales');
      expect(pair.progressiveDisclosure[0].description).toContain(
        'Available tags: CRM, ERP, finance, Sales',
      );
    });
  });

  describe('tag and server filtering in handleSearchToolsRequest', () => {
    it('filters by tags with OR semantics, whitespace/case normalization, and compact server scoping', async () => {
      mockSearchToolsByVector.mockResolvedValue([
        hit('crm', 'crm::create_lead', 0.85),
        hit('erp', 'erp::get_invoice', 0.72),
      ]);

      const res = await handleSearchToolsRequest('create sales order', 10, 'sess-1', '$smart', {
        tags: ['  sales ', 'FINANCE', 'Sales'],
      });
      const payload = parseSearchPayload(res);

      // Server-level tag match keeps compact 4-arg scopedServerNames filtering without allowedToolIds.
      expect(mockSearchToolsByVector).toHaveBeenCalledWith(
        'create sales order',
        10,
        expect.any(Number),
        ['crm', 'erp'],
      );
      expect(payload.tools).toHaveLength(2);
      expect(payload.tools[0].tags).toEqual(['Sales', 'CRM']);
      expect(payload.tools[1].tags).toEqual(['finance', 'ERP']);
      expect(payload.metadata.unmatchedTags).toBeUndefined();
    });

    it('treats empty or whitespace-only tags/servers arrays as unfiltered', async () => {
      mockSearchToolsByVector.mockResolvedValue([hit('plain', 'plain::ping', 0.8)]);

      const res = await handleSearchToolsRequest('ping server', 10, 'sess-1', '$smart', {
        tags: ['   '],
        servers: [],
      });
      const payload = parseSearchPayload(res);

      expect(mockSearchToolsByVector).toHaveBeenCalledWith('ping server', 10, expect.any(Number), [
        'crm',
        'erp',
        'plain',
      ]);
      expect(payload.tools[0]).not.toHaveProperty('tags');
    });

    it('validates that tags and servers are string arrays', async () => {
      await expect(
        handleSearchToolsRequest('ping', 10, 'sess-1', '$smart', { tags: 'sales' as any }),
      ).rejects.toThrow('Tags parameter must be an array of strings');
      await expect(
        handleSearchToolsRequest('ping', 10, 'sess-1', '$smart', { servers: [123 as any] }),
      ).rejects.toThrow('Servers parameter must be an array of strings');
    });

    it('uses allowedToolIds intersection when tool-level tags narrow a server partially', async () => {
      serverConfigs.crm = {
        name: 'crm',
        id: 'crm-id',
        tools: {
          'crm::create_lead': { enabled: true, tags: ['write-only-lead'] },
        },
      };
      serversList[0].config = { description: 'CRM system' };
      mockSearchToolsByVector.mockResolvedValue([hit('crm', 'crm::create_lead', 0.9)]);

      const res = await handleSearchToolsRequest('lead', 10, 'sess-1', '$smart', {
        tags: ['write-only-lead'],
      });
      const payload = parseSearchPayload(res);

      expect(mockSearchToolsByVector).toHaveBeenCalledWith(
        'lead',
        10,
        expect.any(Number),
        ['crm'],
        ['crm:crm::create_lead'],
      );
      expect(payload.tools[0].tags).toEqual(['write-only-lead']);
    });

    it('supports servers scoping using $smart/<group> exposed aliases and rejects hidden internal names', async () => {
      mockGetGroup.mockReturnValue('$smart/team');
      mockGetServersInGroup.mockResolvedValue(['crm']);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'crm', alias: 'sales_hub', tools: 'all' },
      ]);
      mockSearchToolsByVector.mockResolvedValue([hit('crm', 'crm::create_lead', 0.88)]);

      // Using exposed alias succeeds
      const okRes = await handleSearchToolsRequest('lead', 10, 'sess-1', undefined, {
        servers: ['sales_hub'],
      });
      const okPayload = parseSearchPayload(okRes);
      expect(mockSearchToolsByVector).toHaveBeenCalledWith('lead', 10, expect.any(Number), ['crm']);
      expect(okPayload.tools[0].serverName).toBe('sales_hub');
      expect(okPayload.tools[0].tags).toEqual(['Sales', 'CRM']);

      // Using hidden internal name must not match and must short-circuit
      mockSearchToolsByVector.mockClear();
      const hiddenRes = await handleSearchToolsRequest('lead', 10, 'sess-1', undefined, {
        servers: ['crm'],
      });
      const hiddenPayload = parseSearchPayload(hiddenRes);
      expect(mockSearchToolsByVector).not.toHaveBeenCalled();
      expect(hiddenPayload.tools).toEqual([]);
      expect(hiddenPayload.metadata.unmatchedServers).toEqual(['crm']);
      expect(hiddenPayload.metadata.guideline).toContain('Available servers: sales_hub.');
      expect(hiddenPayload.metadata.guideline.split('Available servers:')[1]).not.toContain('crm');
    });

    it('intersects tags and servers with AND semantics and short-circuits when disjoint', async () => {
      // 'finance' exists on 'erp', not on 'crm'
      const res = await handleSearchToolsRequest('invoice', 10, 'sess-1', '$smart', {
        servers: ['crm'],
        tags: ['finance'],
      });
      const payload = parseSearchPayload(res);

      expect(mockSearchToolsByVector).not.toHaveBeenCalled();
      expect(payload.tools).toEqual([]);
      expect(payload.metadata.availableTags).toEqual(['CRM', 'ERP', 'finance', 'Sales']);
      expect(payload.metadata.guideline).toContain(
        'No tools matched tags (finance) within servers (crm)',
      );
    });

    it('hides empty-inventory startOnDemand server tags when all group-listed tools are disabled or policy-denied', async () => {
      serversList.push(
        {
          name: 'lazy-disabled',
          status: 'disconnected',
          enabled: true,
          config: { startOnDemand: true, tags: ['secret-disabled-scope'] },
          tools: [],
        },
        {
          name: 'lazy-denied',
          status: 'disconnected',
          enabled: true,
          config: { startOnDemand: true, tags: ['secret-policy-scope'] },
          tools: [],
        },
      );
      serverConfigs['lazy-disabled'] = {
        name: 'lazy-disabled',
        id: 'lazy-disabled-id',
        tags: ['secret-disabled-scope'],
        tools: { 'lazy-disabled::only_tool': { enabled: false } },
      };
      serverConfigs['lazy-denied'] = {
        name: 'lazy-denied',
        id: 'lazy-denied-id',
        tags: ['secret-policy-scope'],
        tools: {},
      };
      mockGetGroup.mockReturnValue('$smart/restricted');
      mockGetServersInGroup.mockResolvedValue(['lazy-disabled', 'lazy-denied']);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'lazy-disabled', tools: ['only_tool'] },
        { name: 'lazy-denied', tools: ['blocked_tool'] },
      ]);
      mockGetPolicyConfig.mockResolvedValue({
        toolPolicies: [
          {
            id: 'deny-blocked-tool',
            effect: 'deny',
            serverId: 'lazy-denied-id',
            tool: 'blocked_tool',
          },
        ],
      });

      const { tools } = await getSmartRoutingTools('$smart/restricted');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;
      expect(searchTool.description).not.toContain('Available tags:');
      expect(searchTool.description).not.toContain('lazy-disabled');
      expect(searchTool.description).not.toContain('lazy-denied');

      const searchRes = await handleSearchToolsRequest('only tool', 10, 'sess-1', undefined, {
        tags: ['secret-disabled-scope'],
      });
      const searchPayload = parseSearchPayload(searchRes);
      expect(mockSearchToolsByVector).not.toHaveBeenCalled();
      expect(searchPayload.tools).toEqual([]);
      expect(searchPayload.metadata.availableTags).toEqual([]);
    });

    it('hides empty-inventory startOnDemand server tags when filterToolsByGroup removes all group-listed tools (hosted gating)', async () => {
      serversList.push({
        name: 'lazy-hosted',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['secret-hosted-scope'] },
        tools: [],
      });
      serverConfigs['lazy-hosted'] = {
        name: 'lazy-hosted',
        id: 'lazy-hosted-id',
        tags: ['secret-hosted-scope'],
        tools: {},
      };
      mockGetGroup.mockReturnValue('$smart/hosted-only');
      mockGetServersInGroup.mockResolvedValue(['lazy-hosted']);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'lazy-hosted', tools: ['hosted_tool'] },
      ]);
      initSmartRoutingService(
        () => serversList,
        async (_serverName, tools) => tools,
        async () => [],
      );

      const { tools } = await getSmartRoutingTools('$smart/hosted-only');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;
      expect(searchTool.description).not.toContain('Available tags:');
      expect(searchTool.description).not.toContain('lazy-hosted');

      const searchRes = await handleSearchToolsRequest('hosted tool', 10, 'sess-1', undefined, {
        tags: ['secret-hosted-scope'],
      });
      const searchPayload = parseSearchPayload(searchRes);
      expect(mockSearchToolsByVector).not.toHaveBeenCalled();
      expect(searchPayload.tools).toEqual([]);
      expect(searchPayload.metadata.availableTags).toEqual([]);
    });

    it('short-circuits before vector search when all requested tags are unmatched', async () => {
      const res = await handleSearchToolsRequest('billing', 10, 'sess-1', '$smart', {
        tags: ['nonexistent', 'unknown'],
      });
      const payload = parseSearchPayload(res);

      expect(mockSearchToolsByVector).not.toHaveBeenCalled();
      expect(payload.tools).toEqual([]);
      expect(payload.metadata.unmatchedTags).toEqual(['nonexistent', 'unknown']);
      expect(payload.metadata.availableTags).toEqual(['CRM', 'ERP', 'finance', 'Sales']);
      expect(payload.metadata.guideline).toContain('nonexistent, unknown');
      expect(payload.metadata.guideline).toContain('Available tags: CRM, ERP, finance, Sales');
    });

    it('does not silently fall back when valid tags yield no results above similarity threshold', async () => {
      mockSearchToolsByVector.mockResolvedValue([]);

      const res = await handleSearchToolsRequest('non matching query', 10, 'sess-1', '$smart', {
        tags: ['Sales'],
      });
      const payload = parseSearchPayload(res);

      expect(mockSearchToolsByVector).toHaveBeenCalledTimes(1);
      expect(payload.tools).toEqual([]);
      expect(payload.metadata.availableTags).toEqual(['CRM', 'ERP', 'finance', 'Sales']);
      expect(payload.metadata.guideline).toContain('Searched tags: Sales.');
      expect(payload.metadata.guideline).toContain('Searched servers: crm.');
      expect(payload.metadata.guideline).toContain('Available tags: CRM, ERP, finance, Sales.');
    });

    it('returns matching hits and lightweight unmatchedTags hint on partial OR match', async () => {
      mockSearchToolsByVector.mockResolvedValue([hit('crm', 'crm::create_lead', 0.8)]);

      const res = await handleSearchToolsRequest('create lead', 10, 'sess-1', '$smart', {
        tags: ['sales', 'bogus'],
      });
      const payload = parseSearchPayload(res);

      expect(payload.tools).toHaveLength(1);
      expect(payload.tools[0].tags).toEqual(['Sales', 'CRM']);
      expect(payload.metadata.unmatchedTags).toEqual(['bogus']);
      expect(payload.metadata.guideline).toContain('Unmatched tags ignored: bogus.');
    });

    it('preserves tags on fullSchemaTopN-trimmed hits and progressive disclosure hits', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue({
        progressiveDisclosure: false,
        fullSchemaTopN: 1,
      });
      mockSearchToolsByVector.mockResolvedValue([
        hit('crm', 'crm::create_lead', 0.9),
        hit('crm', 'crm::list_deals', 0.8),
      ]);

      const stdRes = await handleSearchToolsRequest('crm', 10, 'sess-1', '$smart', {
        tags: ['crm'],
      });
      const stdPayload = parseSearchPayload(stdRes);
      expect(stdPayload.tools[0].inputSchema).toBeDefined();
      expect(stdPayload.tools[0].tags).toEqual(['Sales', 'CRM']);
      expect(stdPayload.tools[1].inputSchema).toBeUndefined();
      expect(stdPayload.tools[1].tags).toEqual(['Sales', 'CRM']);

      mockGetSmartRoutingConfig.mockResolvedValue({ progressiveDisclosure: true });
      const pdRes = await handleSearchToolsRequest('crm', 10, 'sess-1', '$smart', {
        tags: ['crm'],
      });
      const pdPayload = parseSearchPayload(pdRes);
      expect(pdPayload.tools[0].inputSchema).toBeUndefined();
      expect(pdPayload.tools[0].tags).toEqual(['Sales', 'CRM']);
    });

    it('drops out-of-tag hits returned unexpectedly by vector search (post-filter safeguard)', async () => {
      mockSearchToolsByVector.mockResolvedValue([
        hit('crm', 'crm::create_lead', 0.9),
        hit('plain', 'plain::ping', 0.85),
      ]);

      const res = await handleSearchToolsRequest('ping', 10, 'sess-1', '$smart', {
        tags: ['sales'],
      });
      const payload = parseSearchPayload(res);

      expect(payload.tools.map((t: any) => t.name)).toEqual(['crm::create_lead']);
    });

    it('includes idle startOnDemand servers with cached empty tools when tagged and omits groups with tools=[]', async () => {
      serversList.push({
        name: 'lazy-billing',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['billing'] },
        tools: [],
      });
      serverConfigs['lazy-billing'] = { name: 'lazy-billing', id: 'lazy-id', tags: ['billing'] };

      const { tools } = await getSmartRoutingTools('$smart');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;
      expect(searchTool.description).toContain('billing');

      // Group explicitly selecting tools: [] hides that server's tags
      mockGetServersInGroup.mockResolvedValue(['lazy-billing']);
      mockGetServerConfigsInGroup.mockResolvedValue([{ name: 'lazy-billing', tools: [] }]);
      const { tools: emptyGroupTools } = await getSmartRoutingTools('$smart/empty-tools');
      expect(emptyGroupTools.find((t) => t.name === 'search_tools')!.description).not.toContain(
        'Available tags:',
      );
    });

    it('intersects toolPolicy with tag filtering in allowedToolIds', async () => {
      mockGetPolicyConfig.mockResolvedValue({
        toolPolicies: [
          { id: 'only-list-deals', effect: 'allow', serverId: 'crm-id', tool: 'list_deals' },
        ],
      });
      mockSearchToolsByVector.mockResolvedValue([hit('crm', 'crm::list_deals', 0.85)]);

      const res = await handleSearchToolsRequest('deals', 10, 'sess-1', '$smart', {
        tags: ['sales'],
      });
      const payload = parseSearchPayload(res);

      expect(mockSearchToolsByVector).toHaveBeenCalledWith(
        'deals',
        10,
        expect.any(Number),
        ['crm'],
        ['crm:crm::list_deals'],
      );
      expect(payload.tools.map((t: any) => t.name)).toEqual(['crm::list_deals']);
    });

    it('rejects explicit null for tags and servers', async () => {
      await expect(
        handleSearchToolsRequest('ping', 10, 'sess-1', '$smart', { tags: null as any }),
      ).rejects.toThrow('Tags parameter must be an array of strings');
      await expect(
        handleSearchToolsRequest('ping', 10, 'sess-1', '$smart', { servers: null as any }),
      ).rejects.toThrow('Servers parameter must be an array of strings');
    });

    it('narrows via allowedToolIds when server tags match but disabled tools exist (top-K limit protection)', async () => {
      disabledToolNames.add('crm::create_lead');
      mockSearchToolsByVector.mockResolvedValue([hit('crm', 'crm::list_deals', 0.8)]);

      const res = await handleSearchToolsRequest('deals', 1, 'sess-1', '$smart', {
        tags: ['sales'],
      });
      const payload = parseSearchPayload(res);

      expect(mockSearchToolsByVector).toHaveBeenCalledWith(
        'deals',
        1,
        expect.any(Number),
        ['crm'],
        ['crm:crm::list_deals'],
      );
      expect(payload.tools.map((t: any) => t.name)).toEqual(['crm::list_deals']);
    });

    it('merges tool-scoped and empty-inventory startOnDemand searches sorted by similarity', async () => {
      disabledToolNames.add('crm::create_lead');
      serversList.push({
        name: 'lazy-crm',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['sales'] },
        tools: [],
      });
      serverConfigs['lazy-crm'] = {
        name: 'lazy-crm',
        id: 'lazy-crm-id',
        tags: ['sales'],
      };

      mockSearchToolsByVector
        .mockResolvedValueOnce([hit('crm', 'crm::list_deals', 0.75)])
        .mockResolvedValueOnce([hit('lazy-crm', 'lazy-crm::sync', 0.92)]);

      const res = await handleSearchToolsRequest('sync deals', 2, 'sess-1', '$smart', {
        tags: ['sales'],
      });
      const payload = parseSearchPayload(res);

      expect(mockSearchToolsByVector).toHaveBeenNthCalledWith(
        1,
        'sync deals',
        2,
        expect.any(Number),
        ['crm'],
        ['crm:crm::list_deals'],
      );
      expect(mockSearchToolsByVector).toHaveBeenNthCalledWith(
        2,
        'sync deals',
        2,
        expect.any(Number),
        ['lazy-crm'],
      );
      expect(payload.tools.map((t: any) => t.name)).toEqual(['lazy-crm::sync', 'crm::list_deals']);
    });

    it('reads authoritative stored DAO tags over stale runtime config', async () => {
      serversList[0].config = { description: 'CRM system', tags: ['stale-runtime-tag'] };
      serverConfigs.crm.tags = ['fresh-dao-tag'];
      mockSearchToolsByVector.mockResolvedValue([hit('crm', 'crm::create_lead', 0.85)]);

      const res = await handleSearchToolsRequest('lead', 10, 'sess-1', '$smart', {
        tags: ['fresh-dao-tag'],
      });
      const payload = parseSearchPayload(res);

      expect(mockFindAllServers).toHaveBeenCalledTimes(1);
      expect(mockFindById).not.toHaveBeenCalled();
      expect(payload.tools[0].tags).toEqual(['fresh-dao-tag']);
    });

    it('supports preserveToolNames: true with tag filtering and projection', async () => {
      mockGetGroup.mockReturnValue('$smart/raw-team');
      mockGetServersInGroup.mockResolvedValue(['crm']);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'crm', preserveToolNames: true, tools: 'all' },
      ]);
      mockSearchToolsByVector.mockResolvedValue([hit('crm', 'crm::create_lead', 0.9)]);

      const res = await handleSearchToolsRequest('lead', 10, 'sess-1', undefined, {
        tags: ['sales'],
        servers: ['crm'],
      });
      const payload = parseSearchPayload(res);

      expect(payload.tools[0].name).toBe('create_lead');
      expect(payload.tools[0].serverName).toBe('crm');
      expect(payload.tools[0].tags).toEqual(['Sales', 'CRM']);
    });

    it('applies limit after qualification filtering when merging tool-scoped and empty-inventory searches', async () => {
      disabledToolNames.add('crm::create_lead');
      disabledToolNames.add('lazy-crm::disabled_high');
      serversList.push({
        name: 'lazy-crm',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['sales'] },
        tools: [],
      });
      serverConfigs['lazy-crm'] = {
        name: 'lazy-crm',
        id: 'lazy-crm-id',
        tags: ['sales'],
      };

      mockSearchToolsByVector
        .mockResolvedValueOnce([hit('crm', 'crm::list_deals', 0.75)])
        .mockResolvedValueOnce([hit('lazy-crm', 'lazy-crm::disabled_high', 0.95)]);

      const res = await handleSearchToolsRequest('deals', 1, 'sess-1', '$smart', {
        tags: ['sales'],
      });
      const payload = parseSearchPayload(res);

      expect(payload.tools.map((t: any) => t.name)).toEqual(['crm::list_deals']);
    });

    it('makes tagged idle startOnDemand group-listed tools searchable under active toolPolicy', async () => {
      serversList.push({
        name: 'lazy-crm',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['sales'] },
        tools: [],
      });
      serverConfigs['lazy-crm'] = {
        name: 'lazy-crm',
        id: 'lazy-crm-id',
        tags: ['sales'],
        tools: {},
      };
      mockGetGroup.mockReturnValue('$smart/on-demand-team');
      mockGetServersInGroup.mockResolvedValue(['lazy-crm']);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'lazy-crm', tools: ['list_deals', 'delete_deal'] },
      ]);
      mockGetPolicyConfig.mockResolvedValue({
        toolPolicies: [
          { id: 'allow-lazy-list', effect: 'allow', serverId: 'lazy-crm-id', tool: 'list_deals' },
        ],
      });

      const { tools } = await getSmartRoutingTools('$smart/on-demand-team');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;
      expect(searchTool.description).toContain('lazy-crm');
      expect(searchTool.description).toContain('Available tags: sales');

      mockSearchToolsByVector.mockResolvedValue([
        {
          ...hit('lazy-crm', 'lazy-crm::list_deals', 0.88),
          description: 'List persisted CRM deals',
          inputSchema: schema('stage'),
        },
      ]);

      const taggedRes = await handleSearchToolsRequest('deals', 10, 'sess-1', undefined, {
        tags: ['sales'],
      });
      const taggedPayload = parseSearchPayload(taggedRes);
      expect(mockSearchToolsByVector).toHaveBeenLastCalledWith(
        'deals',
        10,
        expect.any(Number),
        ['lazy-crm'],
        ['lazy-crm:lazy-crm::list_deals'],
      );
      expect(taggedPayload.tools).toEqual([
        expect.objectContaining({
          name: 'lazy-crm::list_deals',
          description: 'List persisted CRM deals',
          inputSchema: schema('stage'),
          serverName: 'lazy-crm',
          tags: ['sales'],
        }),
      ]);

      const unfilteredRes = await handleSearchToolsRequest('deals', 10, 'sess-1');
      const unfilteredPayload = parseSearchPayload(unfilteredRes);
      expect(mockSearchToolsByVector).toHaveBeenLastCalledWith(
        'deals',
        10,
        expect.any(Number),
        ['lazy-crm'],
        ['lazy-crm:lazy-crm::list_deals'],
      );
      expect(unfilteredPayload.tools).toEqual([
        expect.objectContaining({
          name: 'lazy-crm::list_deals',
          description: 'List persisted CRM deals',
          inputSchema: schema('stage'),
          serverName: 'lazy-crm',
          tags: ['sales'],
        }),
      ]);
    });

    it('does not leak or apply excluded sibling tool config on empty-inventory idle servers', async () => {
      serversList.push({
        name: 'lazy-crm',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['sales'] },
        tools: [],
      });
      serverConfigs['lazy-crm'] = {
        name: 'lazy-crm',
        id: 'lazy-crm-id',
        tags: ['sales'],
        tools: {
          // Runtime key belonging to the out-of-group sibling `sync` tool, not bare fallback for `lazy-crm::sync`.
          'lazy-crm::sync': {
            enabled: false,
            tags: ['denied-secret'],
            hiddenParams: ['cursor'],
          },
        },
      };
      mockGetGroup.mockReturnValue('$smart/ambiguous-tools');
      mockGetServersInGroup.mockResolvedValue(['lazy-crm']);
      mockGetServerConfigsInGroup.mockResolvedValue([
        // Sibling `sync` is outside the group; only `lazy-crm::sync` is listed.
        { name: 'lazy-crm', tools: ['lazy-crm::sync'] },
      ]);
      mockGetPolicyConfig.mockResolvedValue({
        toolPolicies: [
          {
            id: 'allow-prefixed-sync',
            effect: 'allow',
            serverId: 'lazy-crm-id',
            tool: 'lazy-crm::sync',
          },
        ],
      });

      const { tools } = await getSmartRoutingTools('$smart/ambiguous-tools');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;
      expect(searchTool.description).toContain('Available tags: sales');
      expect(searchTool.description).not.toContain('denied-secret');

      const schemaWithCursor = {
        type: 'object',
        properties: {
          cursor: { type: 'string' },
          limit: { type: 'number' },
        },
      };
      mockSearchToolsByVector.mockResolvedValue([
        {
          ...hit('lazy-crm', 'lazy-crm::lazy-crm::sync', 0.9),
          description: 'Sync prefixed CRM items',
          inputSchema: schemaWithCursor,
        },
      ]);

      const allowedRes = await handleSearchToolsRequest('sync', 10, 'sess-1', undefined, {
        tags: ['sales'],
      });
      const allowedPayload = parseSearchPayload(allowedRes);
      expect(allowedPayload.tools).toEqual([
        expect.objectContaining({
          name: 'lazy-crm::lazy-crm::sync',
          description: 'Sync prefixed CRM items',
          inputSchema: schemaWithCursor,
          tags: ['sales'],
        }),
      ]);

      mockSearchToolsByVector.mockClear();
      const secretRes = await handleSearchToolsRequest('sync', 10, 'sess-1', undefined, {
        tags: ['denied-secret'],
      });
      const secretPayload = parseSearchPayload(secretRes);
      expect(mockSearchToolsByVector).not.toHaveBeenCalled();
      expect(secretPayload.tools).toEqual([]);
    });

    it('omits unsearchable idle startOnDemand tags when policy is active without an explicit group tool list', async () => {
      serversList.push({
        name: 'lazy-billing',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['billing'] },
        tools: [],
      });
      serverConfigs['lazy-billing'] = {
        name: 'lazy-billing',
        id: 'lazy-billing-id',
        tags: ['billing'],
        tools: {},
      };
      mockGetPolicyConfig.mockResolvedValue({
        toolPolicies: [
          { id: 'allow-crm-list', effect: 'allow', serverId: 'crm-id', tool: 'list_deals' },
        ],
      });

      const { tools: rootTools } = await getSmartRoutingTools('$smart');
      const rootSearch = rootTools.find((t) => t.name === 'search_tools')!;
      expect(rootSearch.description).not.toContain('lazy-billing');
      expect(rootSearch.description).not.toContain('billing');

      mockGetGroup.mockReturnValue('$smart/all-tools');
      mockGetServersInGroup.mockResolvedValue(['lazy-billing']);
      mockGetServerConfigsInGroup.mockResolvedValue([{ name: 'lazy-billing', tools: 'all' }]);

      const { tools: groupTools } = await getSmartRoutingTools('$smart/all-tools');
      const groupSearch = groupTools.find((t) => t.name === 'search_tools')!;
      expect(groupSearch.description).not.toContain('lazy-billing');
      expect(groupSearch.description).not.toContain('Available tags:');
    });

    it('narrows empty-inventory group-listed idle servers via allowedToolIds even without active toolPolicy', async () => {
      serversList.push({
        name: 'lazy-crm',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['sales'] },
        tools: [],
      });
      serverConfigs['lazy-crm'] = {
        name: 'lazy-crm',
        id: 'lazy-crm-id',
        tags: ['sales'],
        tools: {},
      };
      mockGetGroup.mockReturnValue('$smart/partial-idle');
      mockGetServersInGroup.mockResolvedValue(['lazy-crm']);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'lazy-crm', tools: ['list_deals'] },
      ]);

      mockSearchToolsByVector.mockResolvedValue([
        {
          ...hit('lazy-crm', 'lazy-crm::list_deals', 0.87),
          description: 'List persisted CRM deals',
          inputSchema: schema('stage'),
        },
      ]);

      const res = await handleSearchToolsRequest('deals', 10, 'sess-1', undefined, {
        tags: ['sales'],
      });
      const payload = parseSearchPayload(res);

      expect(mockSearchToolsByVector).toHaveBeenCalledWith(
        'deals',
        10,
        expect.any(Number),
        ['lazy-crm'],
        ['lazy-crm:lazy-crm::list_deals'],
      );
      expect(payload.tools).toEqual([
        expect.objectContaining({
          name: 'lazy-crm::list_deals',
          description: 'List persisted CRM deals',
          inputSchema: schema('stage'),
          tags: ['sales'],
        }),
      ]);
    });

    it('preserves unambiguous bare-name tool tags and hiddenParams on empty-inventory idle servers', async () => {
      serversList.push({
        name: 'lazy-crm',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['sales'] },
        tools: [],
      });
      serverConfigs['lazy-crm'] = {
        name: 'lazy-crm',
        id: 'lazy-crm-id',
        tags: ['sales'],
        tools: {
          list_deals: { tags: ['pipeline'], hiddenParams: ['cursor'] },
        },
      };
      mockGetGroup.mockReturnValue('$smart/unambiguous-bare');
      mockGetServersInGroup.mockResolvedValue(['lazy-crm']);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'lazy-crm', tools: ['list_deals'] },
      ]);

      const { tools } = await getSmartRoutingTools('$smart/unambiguous-bare');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;
      expect(searchTool.description).toContain('Available tags: pipeline, sales');

      mockSearchToolsByVector.mockResolvedValue([
        {
          ...hit('lazy-crm', 'lazy-crm::list_deals', 0.91),
          description: 'List CRM pipeline deals',
          inputSchema: {
            type: 'object',
            properties: {
              cursor: { type: 'string' },
              limit: { type: 'number' },
            },
          },
        },
      ]);

      const res = await handleSearchToolsRequest('deals', 10, 'sess-1', undefined, {
        tags: ['pipeline'],
      });
      const payload = parseSearchPayload(res);
      expect(payload.tools).toEqual([
        expect.objectContaining({
          name: 'lazy-crm::list_deals',
          description: 'List CRM pipeline deals',
          inputSchema: {
            type: 'object',
            properties: {
              limit: { type: 'number' },
            },
          },
          tags: ['sales', 'pipeline'],
        }),
      ]);
    });

    it('preserves prefixed bare-name config when complete cached server inventory proves no sibling collision', async () => {
      serversList.push({
        name: 'lazy-crm',
        status: 'disconnected',
        enabled: true,
        config: { startOnDemand: true, tags: ['sales'] },
        tools: [
          {
            name: 'lazy-crm::lazy-crm::sync',
            description: 'Sync CRM migration items',
            inputSchema: {
              type: 'object',
              properties: {
                cursor: { type: 'string' },
                limit: { type: 'number' },
              },
            },
          },
        ],
      });
      serverConfigs['lazy-crm'] = {
        name: 'lazy-crm',
        id: 'lazy-crm-id',
        tags: ['sales'],
        tools: {
          'lazy-crm::sync': { tags: ['migration'], hiddenParams: ['cursor'] },
        },
      };
      mockGetGroup.mockReturnValue('$smart/cached-bare');
      mockGetServersInGroup.mockResolvedValue(['lazy-crm']);
      mockGetServerConfigsInGroup.mockResolvedValue([
        { name: 'lazy-crm', tools: ['lazy-crm::sync'] },
      ]);

      const { tools } = await getSmartRoutingTools('$smart/cached-bare');
      const searchTool = tools.find((t) => t.name === 'search_tools')!;
      expect(searchTool.description).toContain('Available tags: migration, sales');

      mockSearchToolsByVector.mockResolvedValue([
        hit('lazy-crm', 'lazy-crm::lazy-crm::sync', 0.91),
      ]);

      const res = await handleSearchToolsRequest('sync', 10, 'sess-1', undefined, {
        tags: ['migration'],
      });
      const payload = parseSearchPayload(res);
      expect(payload.tools).toEqual([
        expect.objectContaining({
          name: 'lazy-crm::lazy-crm::sync',
          inputSchema: {
            type: 'object',
            properties: {
              limit: { type: 'number' },
            },
          },
          tags: ['sales', 'migration'],
        }),
      ]);

      // Server-level tag filter also matches the same tool via union inheritance without duplicating tags.
      const serverTagRes = await handleSearchToolsRequest('sync', 10, 'sess-1', undefined, {
        tags: ['sales'],
      });
      const serverTagPayload = parseSearchPayload(serverTagRes);
      expect(serverTagPayload.tools.map((t: any) => t.name)).toEqual(['lazy-crm::lazy-crm::sync']);
    });
  });
});
