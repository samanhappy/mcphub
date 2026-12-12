import { getActivityLoggingService } from '../../src/services/activityLoggingService.js';

const mockCreate = jest.fn();
const mockGetActivityDao = jest.fn(() => ({
  create: mockCreate,
}));
const mockIsActivityLoggingEnabled = jest.fn(() => true);
const mockGetCachedSystemConfig = jest.fn(() => null as any);

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getActivityDao: jest.fn(() => mockGetActivityDao()),
  isActivityLoggingEnabled: jest.fn(() => mockIsActivityLoggingEnabled()),
}));

jest.mock('../../src/utils/systemConfigCache.js', () => ({
  getCachedSystemConfig: jest.fn(() => mockGetCachedSystemConfig()),
}));

describe('ActivityLoggingService', () => {
  it.each(['hasCredentialTemplate', 'requestScoped'] as const)(
    'retains policy reasons while %s suppresses credential payloads and errors',
    async (credentialFlag) => {
      const policy = {
        decision: 'deny' as const,
        reason: 'matching-deny',
        policyId: 'block',
        serverId: 'server-id',
        groupId: 'group-id',
      };
      await getActivityLoggingService().logToolCall({
        server: 'demo',
        tool: 'write',
        duration: 0,
        status: 'error',
        username: 'alice',
        keyId: 'key-id',
        policy,
        [credentialFlag]: true,
        input: { secret: 'never-store' },
        output: { result: 'never-store' },
        errorMessage: 'never-store',
      });
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({ policy, username: 'alice', keyId: 'key-id' }),
      );
      expect(JSON.stringify(mockCreate.mock.calls[0][0])).not.toContain('never-store');
    },
  );

  beforeEach(() => {
    jest.clearAllMocks();
    mockCreate.mockResolvedValue(undefined);
    mockIsActivityLoggingEnabled.mockReturnValue(true);
    mockGetActivityDao.mockReturnValue({ create: mockCreate });
    mockGetCachedSystemConfig.mockReturnValue(null);
  });

  it('persists sourceIp when logging tool calls', async () => {
    const activityLoggingService = getActivityLoggingService();

    await activityLoggingService.logToolCall({
      server: 'demo-server',
      tool: 'demo-tool',
      duration: 42,
      status: 'success',
      input: { hello: 'world' },
      output: { ok: true },
      sourceIp: '203.0.113.10',
    });

    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        server: 'demo-server',
        tool: 'demo-tool',
        duration: 42,
        status: 'success',
        sourceIp: '203.0.113.10',
      }),
    );
  });

  it('persists username when logging tool calls', async () => {
    const activityLoggingService = getActivityLoggingService();

    await activityLoggingService.logToolCall({
      server: 'demo-server',
      tool: 'demo-tool',
      duration: 42,
      status: 'success',
      username: 'alice',
    } as any);

    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        username: 'alice',
      }),
    );
  });

  it('stores tool input/output verbatim without redacting field values', async () => {
    const activityLoggingService = getActivityLoggingService();

    await activityLoggingService.logToolCall({
      server: 'demo-server',
      tool: 'demo-tool',
      duration: 1,
      status: 'success',
      input: { authorization: 'Bearer real-token', apiKey: 'sk-live-123' },
      output: { result: 'access_token=stays' },
    });

    const persisted = mockCreate.mock.calls[0][0];
    expect(persisted.input).toContain('Bearer real-token');
    expect(persisted.input).toContain('sk-live-123');
    expect(persisted.input).not.toContain('[REDACTED]');
    expect(persisted.output).toContain('access_token=stays');
  });

  it('omits tool payloads when storeToolPayload is disabled', async () => {
    mockGetCachedSystemConfig.mockReturnValue({ activityLog: { storeToolPayload: false } });
    const activityLoggingService = getActivityLoggingService();

    await activityLoggingService.logToolCall({
      server: 'demo-server',
      tool: 'demo-tool',
      duration: 1,
      status: 'success',
      input: { secret: 'do-not-store' },
      output: { ok: true },
    });

    const persisted = mockCreate.mock.calls[0][0];
    expect(persisted.input).not.toContain('do-not-store');
    expect(persisted.input).toContain('_omitted');
    expect(persisted.input).toContain('activityLog.storeToolPayload is disabled');
    expect(persisted.output).toContain('_omitted');
  });

  it('stores tool payloads by default when no config is set', async () => {
    const activityLoggingService = getActivityLoggingService();

    await activityLoggingService.logToolCall({
      server: 'demo-server',
      tool: 'demo-tool',
      duration: 1,
      status: 'success',
      input: { value: 'kept' },
      hasCredentialTemplate: false,
    });

    const persisted = mockCreate.mock.calls[0][0];
    expect(persisted.input).toContain('kept');
    expect(persisted.input).not.toContain('_omitted');
  });

  it('omits tool payloads for credential-templated servers', async () => {
    const activityLoggingService = getActivityLoggingService();

    await activityLoggingService.logToolCall({
      server: 'personal-server',
      tool: 'echo-secret',
      duration: 1,
      status: 'success',
      input: { secret: 'alice-personal-secret' },
      output: { echoed: 'alice-personal-secret' },
      errorMessage: 'upstream alice-personal-secret',
      hasCredentialTemplate: true,
    });

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const persisted = mockCreate.mock.calls[0][0];
    expect(persisted.input).toContain('_omitted');
    expect(persisted.input).toContain('security policy');
    expect(persisted.input).not.toContain('storeToolPayload');
    expect(persisted.output).toContain('_omitted');
    expect(persisted.errorMessage).toBe('Credential-templated server tool call failed');
    expect(JSON.stringify(persisted)).not.toContain('alice-personal-secret');
  });
});
