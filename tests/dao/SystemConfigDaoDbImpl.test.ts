import { SystemConfigDaoDbImpl } from '../../src/dao/SystemConfigDaoDbImpl.js';
import { RequestContextService } from '../../src/services/requestContextService.js';

const mockGet = jest.fn();
const mockUpdate = jest.fn();
const mockReset = jest.fn();
jest.mock('../../src/db/repositories/SystemConfigRepository.js', () => ({
  SystemConfigRepository: jest.fn(() => ({ get: mockGet, update: mockUpdate, reset: mockReset })),
}));

it('isolates preview normalization from simultaneous database migrations', async () => {
  const legacy = { smartRouting: { openaiApiKey: 'example' } };
  const normalized = { smartRouting: { llmProviderApiKey: 'example' } };
  mockGet.mockResolvedValue(legacy);
  mockUpdate.mockClear().mockResolvedValue(normalized);
  const dao = new SystemConfigDaoDbImpl();
  const context = RequestContextService.getInstance();
  const preview = context.runAsReadOnlyPreview(() => dao.get());
  const normal = dao.get();
  await expect(preview).resolves.toMatchObject(normalized);
  await expect(normal).resolves.toMatchObject(normalized);
  expect(mockUpdate).toHaveBeenCalledTimes(1);
  expect(mockUpdate).toHaveBeenCalledWith(normalized);
  expect(legacy.smartRouting).toEqual({ openaiApiKey: 'example' });
});

it('preserves the network policy in database DAO reads, updates and resets', async () => {
  const network = { allowedCidrs: ['192.168.1.0/24', 'fd00::/64'], fakeIpExceptions: [{serverId: 'trusted', hostname: 'mcp.example.com'}] };
  mockGet.mockResolvedValue({ network });
  mockUpdate.mockResolvedValue({ network });
  mockReset.mockResolvedValue({});
  const dao = new SystemConfigDaoDbImpl();
  expect((await dao.get()).network).toEqual(network);
  expect((await dao.update({ network })).network).toEqual(network);
  expect(mockUpdate).toHaveBeenCalledWith({ network });
  expect((await dao.reset()).network).toBeUndefined();
});

it('round-trips tool policies through the database mapping and rejects invalid rules', async () => {
  const toolPolicies = [{ id: 'read', effect: 'allow' as const, keyId: 'key', tool: 'read' }];
  mockGet.mockResolvedValue({ toolPolicies });
  mockUpdate.mockResolvedValue({ toolPolicies });
  const dao = new SystemConfigDaoDbImpl();
  expect((await dao.get()).toolPolicies).toEqual(toolPolicies);
  expect((await dao.update({ toolPolicies })).toolPolicies).toEqual(toolPolicies);
  expect(mockUpdate).toHaveBeenLastCalledWith({ toolPolicies });
  await expect(dao.update({ toolPolicies: null as never })).rejects.toThrow();
  await expect(dao.updateSection('toolPolicies', null as never)).rejects.toThrow(
    'toolPolicies must be an array',
  );
});

it.each([null, undefined])(
  'normalizes unset database policies (%s) on reads, unrelated updates and resets',
  async (toolPolicies) => {
    mockGet.mockResolvedValue({ toolPolicies });
    mockUpdate.mockResolvedValue({ toolPolicies });
    mockReset.mockResolvedValue({ toolPolicies });
    const dao = new SystemConfigDaoDbImpl();
    expect((await dao.get()).toolPolicies).toEqual([]);
    expect((await dao.update({ nameSeparator: '-' })).toolPolicies).toEqual([]);
    expect((await dao.reset()).toolPolicies).toEqual([]);
  },
);

it('round-trips dashboard branding through database reads, updates and resets', async () => {
  mockGet.mockResolvedValue({ dashboardName: 'Team MCP' });
  mockUpdate.mockResolvedValue({ dashboardName: '' });
  mockReset.mockResolvedValue({});
  const dao = new SystemConfigDaoDbImpl();
  expect((await dao.get()).dashboardName).toBe('Team MCP');
  expect((await dao.update({ dashboardName: '' })).dashboardName).toBe('');
  expect(mockUpdate).toHaveBeenLastCalledWith({ dashboardName: '' });
  expect((await dao.reset()).dashboardName).toBeUndefined();
});

it('round-trips tool-name compatibility in database mode', async () => {
  mockGet.mockResolvedValue({ normalizeToolNames: true });
  mockUpdate.mockResolvedValue({ normalizeToolNames: false });
  mockReset.mockResolvedValue({});
  const dao = new SystemConfigDaoDbImpl();
  expect((await dao.get()).normalizeToolNames).toBe(true);
  expect((await dao.update({ normalizeToolNames: false })).normalizeToolNames).toBe(false);
  expect(mockUpdate).toHaveBeenLastCalledWith({ normalizeToolNames: false });
  expect((await dao.reset()).normalizeToolNames).toBeUndefined();
});
