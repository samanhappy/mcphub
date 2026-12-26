const mockImportTemplate = jest.fn();
const mockStartImportedServers = jest.fn();
const afterCommit: Array<() => unknown> = [];

jest.mock('../../src/services/templateService.js', () => ({
  importTemplate: (...args: unknown[]) => mockImportTemplate(...args),
  exportTemplate: jest.fn(),
  exportGroupTemplate: jest.fn(),
}));
jest.mock('../../src/services/mcpService.js', () => ({
  startImportedServers: (...args: unknown[]) => mockStartImportedServers(...args),
}));
jest.mock('../../src/services/auditService.js', () => ({ recordAuditEvent: jest.fn() }));
jest.mock('../../src/db/transactionContext.js', () => ({
  runAfterTransactionCommit: async (effect: () => unknown) => {
    afterCommit.push(effect);
  },
}));

import { importConfigTemplate } from '../../src/controllers/templateController.js';

const importWith = async (details: unknown[], success = true) => {
  mockImportTemplate.mockResolvedValue({ success, details, requiredEnvVars: [] });
  const res: any = { json: jest.fn() };
  res.status = jest.fn(() => res);
  const body = { version: '1.0', name: 'T', servers: {}, groups: [] };
  await importConfigTemplate({ body, user: { username: 'admin' } } as any, res);
  return res;
};

describe('importConfigTemplate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    afterCommit.length = 0;
    mockStartImportedServers.mockResolvedValue(undefined);
  });

  it('connects the created servers once the import is saved', async () => {
    const created = { type: 'server', name: 'new', action: 'created', missingEnvVars: ['KEY'] };
    const res = await importWith([
      created,
      { type: 'server', name: 'old', action: 'skipped' },
      { type: 'server', name: 'bad', action: 'failed' },
      { type: 'group', name: 'team', action: 'created' },
    ]);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockStartImportedServers).not.toHaveBeenCalled();
    afterCommit.forEach((effect) => effect());
    expect(mockStartImportedServers).toHaveBeenCalledTimes(1);
    expect(mockStartImportedServers).toHaveBeenCalledWith([created]);
  });

  it('does nothing when no server was created', async () => {
    await importWith([{ type: 'server', name: 'old', action: 'skipped' }]);
    expect(afterCommit).toHaveLength(0);
  });

  it('still succeeds when connecting fails', async () => {
    mockStartImportedServers.mockRejectedValue(new Error('boom'));
    const res = await importWith([{ type: 'server', name: 'new', action: 'created' }]);
    expect(() => afterCommit.forEach((effect) => effect())).not.toThrow();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
