const mockListUsernames = jest.fn();
const mockFindAllServers = jest.fn();
const mockFindUser = jest.fn();
const mockGetTools = jest.fn();
const mockSync = jest.fn();
const mockGetSmartRoutingConfig = jest.fn();

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getCredentialBindingDao: () => ({ listUsernames: mockListUsernames }),
  getServerDao: () => ({ findAll: mockFindAllServers }),
  getUserDao: () => ({ findByUsername: mockFindUser }),
}));
jest.mock('../../src/services/mcpService.js', () => ({
  getServerToolsForPrincipal: mockGetTools,
  syncCredentialServerToolEmbeddings: mockSync,
}));
jest.mock('../../src/utils/smartRouting.js', () => ({
  getSmartRoutingConfig: mockGetSmartRoutingConfig,
}));

import {
  collectBoundUserTools,
  resyncCredentialServers,
} from '../../src/services/credentialServerIndexService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';

const credentialTemplate = [{ target: 'headers', name: 'Authorization' }];
const shared = { name: 'shared', owner: 'admin', enabled: true, credentialTemplate };
const read = { name: 'read' };
const rotate = { name: 'rotate' };

beforeEach(() => {
  jest.resetAllMocks();
  mockGetSmartRoutingConfig.mockResolvedValue({ enabled: true });
  mockFindAllServers.mockResolvedValue([shared]);
  mockListUsernames.mockResolvedValue(['bob', 'admin']);
  mockFindUser.mockImplementation(async (username: string) => ({
    username,
    isAdmin: username === 'admin',
  }));
  mockGetTools.mockImplementation(async (_server: string, { username }: { username: string }) =>
    username === 'bob' ? [read, rotate] : [read],
  );
  mockSync.mockImplementation(async (_server: string, tools: unknown[]) => tools.length);
});

describe('resyncCredentialServers', () => {
  it("replaces a server's index with the tools of all bound users", async () => {
    await resyncCredentialServers();

    expect(mockGetTools.mock.calls.map(([, { username }]) => username)).toEqual(['admin', 'bob']);
    expect(mockSync.mock.calls).toEqual([['shared', [read, rotate], undefined]]);
  });

  it('covers personal OAuth and leaves disabled and ordinary servers alone', async () => {
    mockFindAllServers.mockResolvedValue([
      { name: 'ordinary', enabled: true },
      { ...shared, name: 'disabled', enabled: false },
      { name: 'oauth', enabled: true, oauth: { identityMode: 'personal' } },
    ]);

    await resyncCredentialServers();

    expect(mockSync.mock.calls.map(([name]) => name)).toEqual(['oauth']);
  });

  it('removes nothing when the tools of one user could not be read', async () => {
    mockGetTools.mockImplementation(async (_server: string, { username }: { username: string }) => {
      if (username === 'bob') throw new Error('upstream down');
      return [read];
    });

    await resyncCredentialServers();

    expect(mockSync.mock.calls).toEqual([['shared', [read], { partial: true }]]);
  });

  it.each([
    ['someone bound credentials meanwhile', async () => ['bob', 'admin', 'carol']],
    [
      'the bindings could not be read again',
      async () => {
        throw new Error('database down');
      },
    ],
  ])('removes nothing when %s', async (_case, secondListing) => {
    mockListUsernames
      .mockResolvedValueOnce(['bob', 'admin'])
      .mockImplementationOnce(secondListing as () => Promise<string[]>);

    await resyncCredentialServers();

    expect(mockSync.mock.calls).toEqual([['shared', [read, rotate], { partial: true }]]);
  });

  it('keeps the index of a server whose tools nobody could read', async () => {
    mockGetTools.mockRejectedValue(new Error('upstream down'));
    await resyncCredentialServers();
    mockListUsernames.mockResolvedValue([]);
    await resyncCredentialServers();

    expect(mockSync).not.toHaveBeenCalled();
  });

  it('continues with the next server after a failed write', async () => {
    mockFindAllServers.mockResolvedValue([shared, { ...shared, name: 'other' }]);
    mockSync.mockRejectedValueOnce(new Error('embedding provider down'));

    await resyncCredentialServers();

    expect(mockSync.mock.calls.map(([name]) => name)).toEqual(['shared', 'other']);
  });

  it('connects as nobody once Smart Routing is disabled', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({ enabled: false });

    await resyncCredentialServers();

    expect(mockGetTools).not.toHaveBeenCalled();
  });

  it('starts over once when requested again during a pass', async () => {
    mockFindAllServers.mockResolvedValue([shared, { ...shared, name: 'other' }]);
    let repeated: Array<Promise<void>> = [];
    mockSync.mockImplementationOnce(async () => {
      repeated = [resyncCredentialServers(), resyncCredentialServers()];
      return 0;
    });

    await resyncCredentialServers();
    await Promise.all(repeated);

    // The write of the first pass may have been dropped with the old configuration.
    expect(mockSync.mock.calls.map(([name]) => name)).toEqual(['shared', 'shared', 'other']);
  });
});

describe('collectBoundUserTools', () => {
  it('does not connect as a user with the headers of the current request', async () => {
    const requests = RequestContextService.getInstance();
    const headers: unknown[] = [];
    mockGetTools.mockImplementation(async () => {
      headers.push(requests.getHeaders());
      return [read];
    });

    await requests.runWithCustomRequestContext(
      { headers: { authorization: 'admin-session' } },
      () => collectBoundUserTools('shared', 'admin'),
    );

    expect(headers).toEqual([null, null]);
  });
});
