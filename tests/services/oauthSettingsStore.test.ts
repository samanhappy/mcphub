jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(),
}));

import { getServerDao } from '../../src/dao/index.js';
import {
  persistClientCredentials,
  persistTokens,
  clearOAuthData,
} from '../../src/services/oauthSettingsStore.js';

describe('persistClientCredentials: explicitly-empty vs unset scopes (#1227)', () => {
  const findById = jest.fn();
  const update = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    (getServerDao as jest.Mock).mockReturnValue({ findById, update });
    findById.mockResolvedValue({ name: 'pcloud', url: 'https://mcp.pcloud.com/mcp' });
    update.mockImplementation(async (_name: string, patch: Record<string, unknown>) => ({
      name: 'pcloud',
      url: 'https://mcp.pcloud.com/mcp',
      ...patch,
    }));
  });

  it('persists an explicitly empty scopes array instead of dropping it', async () => {
    const result = await persistClientCredentials('pcloud', {
      clientId: 'client-id',
      scopes: [],
    });

    expect(update).toHaveBeenCalledWith(
      'pcloud',
      expect.objectContaining({ oauth: expect.objectContaining({ scopes: [] }) }),
      { runtimeOAuth: true },
    );
    expect(result?.oauth.scopes).toEqual([]);
  });

  it('leaves scopes untouched when none were resolved', async () => {
    await persistClientCredentials('pcloud', {
      clientId: 'client-id',
    });

    const patch = update.mock.calls[0][1];
    expect(patch.oauth).not.toHaveProperty('scopes');
  });

  const documentUrl = 'https://hub.example.com/oauth/client-metadata.json';

  it('marks a client ID the CIMD path published for this hub', async () => {
    const published = await persistClientCredentials('pcloud', {
      clientId: documentUrl,
      clientIdIsMetadataDocument: true,
    });

    expect(published?.oauth.clientIdIsMetadataDocument).toBe(true);
  });

  it('clears the marker when a dynamically registered client replaces the document URL', async () => {
    // Left behind, the marker would make the registered client look like a document
    // URL this hub published, and the next authorization would discard it.
    findById.mockResolvedValue({
      name: 'pcloud',
      url: 'https://mcp.pcloud.com/mcp',
      oauth: { clientId: documentUrl, clientIdIsMetadataDocument: true },
    });

    const registered = await persistClientCredentials('pcloud', { clientId: 'registered-client' });

    expect(registered?.oauth).not.toHaveProperty('clientIdIsMetadataDocument');
    expect(registered?.oauth.clientId).toBe('registered-client');
  });

  it('persists a non-empty scopes array as before', async () => {
    const result = await persistClientCredentials('pcloud', {
      clientId: 'client-id',
      scopes: ['read', 'write'],
    });

    expect(result?.oauth.scopes).toEqual(['read', 'write']);
  });

  it('preserves absolute token expiry through shared storage and clears it with tokens', async () => {
    const saved = await persistTokens('pcloud', {
      accessToken: 'token',
      accessTokenExpiresAt: 12345,
    });
    expect(saved?.oauth.accessTokenExpiresAt).toBe(12345);
    findById.mockResolvedValue({ name: 'pcloud', ...saved });
    expect(
      (await persistTokens('pcloud', { accessToken: 'new', accessTokenExpiresAt: null }))?.oauth
        .accessTokenExpiresAt,
    ).toBeUndefined();
    expect((await clearOAuthData('pcloud', 'tokens'))?.oauth).not.toHaveProperty(
      'accessTokenExpiresAt',
    );
  });
});
