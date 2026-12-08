import { getOAuthApprovalDao } from '../dao/index.js';
import { isApprovalGrantValid } from './oauthApprovalService.js';

jest.mock('../dao/index.js', () => ({
  getOAuthApprovalDao: jest.fn(),
}));

const mockedGetOAuthApprovalDao = jest.mocked(getOAuthApprovalDao);
const findById = jest.fn();

describe('isApprovalGrantValid resource binding', () => {
  const resource = 'https://gateway.example.com/mcp';
  const approval = {
    id: 'approval-1',
    username: 'alice',
    sessionVersion: 'session-v1',
    clientId: 'client-1',
    clientFingerprint: 'fingerprint',
    redirectUri: 'https://client.example.com/callback',
    resource,
    scopes: ['read'],
    approvedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    findById.mockResolvedValue(approval);
    mockedGetOAuthApprovalDao.mockReturnValue({ findById } as never);
  });

  it('accepts a grant for the resource that was approved', async () => {
    await expect(
      isApprovalGrantValid(
        { username: 'alice', sessionVersion: 'session-v1', approvalId: 'approval-1' },
        'client-1',
        resource,
      ),
    ).resolves.toBe(true);
  });

  it('rejects a grant when the requested resource differs from the approved resource', async () => {
    await expect(
      isApprovalGrantValid(
        { username: 'alice', sessionVersion: 'session-v1', approvalId: 'approval-1' },
        'client-1',
        'https://gateway.example.com/other-mcp',
      ),
    ).resolves.toBe(false);
  });
});
