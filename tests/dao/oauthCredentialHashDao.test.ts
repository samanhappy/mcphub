import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IsNull } from 'typeorm';
import { clearSettingsCache } from '../../src/config/index.js';
import { OAuthClientDaoImpl } from '../../src/dao/OAuthClientDao.js';
import { OAuthTokenDaoImpl } from '../../src/dao/OAuthTokenDao.js';
import { hashOAuthCredential } from '../../src/utils/oauthCredentialHash.js';

const mockClientRepo = {
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn((v: unknown) => v),
  save: jest.fn(async (v: unknown) => v),
  merge: jest.fn((target: Record<string, unknown>, patch: Record<string, unknown>) => ({
    ...target,
    ...patch,
  })),
  update: jest.fn(),
  delete: jest.fn(),
  count: jest.fn(),
};

const mockTokenRepo = {
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn((v: unknown) => v),
  save: jest.fn(async (v: unknown) => v),
  merge: jest.fn((target: Record<string, unknown>, patch: Record<string, unknown>) => ({
    ...target,
    ...patch,
  })),
  update: jest.fn(),
  delete: jest.fn(),
  count: jest.fn(),
};

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => ({
    getRepository: (entity: { name?: string }) =>
      entity?.name === 'OAuthClient' ? mockClientRepo : mockTokenRepo,
  }),
}));

import { OAuthClientRepository } from '../../src/db/repositories/OAuthClientRepository.js';
import { OAuthTokenRepository } from '../../src/db/repositories/OAuthTokenRepository.js';

const originalHashSetting = process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS;
beforeEach(() => {
  process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS = 'true';
});
afterEach(() => {
  if (originalHashSetting === undefined) delete process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS;
  else process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS = originalHashSetting;
});

describe('JSON OAuth DAOs store credentials hashed at rest and migrate legacy records in place', () => {
  let tmpDir: string;
  let settingsPath: string;
  const originalPath = process.env.MCPHUB_SETTING_PATH;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-oauth-hash-'));
    settingsPath = path.join(tmpDir, 'mcp_settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ mcpServers: {} }, null, 2));
    process.env.MCPHUB_SETTING_PATH = settingsPath;
    clearSettingsCache();
  });

  afterEach(() => {
    clearSettingsCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (originalPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
    else process.env.MCPHUB_SETTING_PATH = originalPath;
  });

  it('keeps the format older versions read by default, and reads both formats', async () => {
    const clients = new OAuthClientDaoImpl();
    const tokens = new OAuthTokenDaoImpl();
    const stored = () => {
      const { oauthClients, oauthTokens } = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      return { client: oauthClients[0], tokens: oauthTokens };
    };
    const token = (name: string) => ({
      accessToken: `access-${name}`,
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      refreshToken: `refresh-${name}`,
      refreshTokenExpiresAt: new Date(Date.now() + 3_600_000),
      clientId: 'client',
      username: 'alice',
    });

    // Written while hashing was enabled
    await clients.create({
      clientId: 'client',
      clientSecret: 'secret-1',
      name: 'Client',
      redirectUris: ['https://app.example/cb'],
      grants: ['authorization_code'],
    });
    await tokens.create(token('hashed'));
    expect(stored().client.clientSecret).toBeUndefined();

    delete process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS;
    expect(await clients.validateCredentials('client', 'secret-1')).toBe(true);
    expect(await tokens.findByAccessToken('access-hashed')).not.toBeNull();

    await clients.update('client', { clientSecret: 'secret-2' });
    await tokens.create(token('raw'));
    expect(stored().client).toMatchObject({ clientSecret: 'secret-2' });
    expect(stored().client).not.toHaveProperty('clientSecretHash');
    expect(stored().tokens[1]).toMatchObject({
      accessToken: 'access-raw',
      refreshToken: 'refresh-raw',
    });
    expect(stored().tokens[1]).not.toHaveProperty('accessTokenHash');
    expect(stored().tokens[1]).not.toHaveProperty('refreshTokenHash');
    expect(await clients.validateCredentials('client', 'secret-1')).toBe(false);
    expect(await clients.validateCredentials('client', 'secret-2')).toBe(true);
    expect(await tokens.findByRefreshToken('refresh-raw')).not.toBeNull();
    expect(await tokens.revokeToken('refresh-hashed')).toBe(true);
    expect(stored().tokens).toHaveLength(1);
  });

  it('stores OAuth client secrets only as SHA-256 hashes and rotates them hashed', async () => {
    const dao = new OAuthClientDaoImpl();
    const rawSecret = 'raw-client-secret-value-12345';

    const created = await dao.create({
      clientId: 'conf-client',
      clientSecret: rawSecret,
      name: 'Confidential Client',
      redirectUris: ['https://app.example/cb'],
      grants: ['authorization_code', 'refresh_token'],
      scopes: ['read'],
    });

    // Returned once on creation
    expect(created.clientSecret).toBe(rawSecret);
    expect(created.clientSecretHash).toBe(hashOAuthCredential(rawSecret));

    // Stored file contains no plaintext secret
    const rawFile = fs.readFileSync(settingsPath, 'utf8');
    expect(rawFile).not.toContain(rawSecret);
    expect(rawFile).toContain(hashOAuthCredential(rawSecret));

    // Subsequent reads never expose plaintext
    const loaded = await dao.findByClientId('conf-client');
    expect(loaded?.clientSecret).toBeUndefined();
    expect(loaded?.clientSecretHash).toBe(hashOAuthCredential(rawSecret));
    expect(await dao.validateCredentials('conf-client', rawSecret)).toBe(true);
    expect(await dao.validateCredentials('conf-client', 'wrong-secret')).toBe(false);

    // Regenerating secret replaces hash and never writes plaintext
    const nextSecret = 'rotated-client-secret-67890';
    await dao.update('conf-client', { clientSecret: nextSecret });
    const rawAfterRotate = fs.readFileSync(settingsPath, 'utf8');
    expect(rawAfterRotate).not.toContain(nextSecret);
    expect(rawAfterRotate).toContain(hashOAuthCredential(nextSecret));
    expect(await dao.validateCredentials('conf-client', rawSecret)).toBe(false);
    expect(await dao.validateCredentials('conf-client', nextSecret)).toBe(true);
  });

  it('migrates legacy plaintext client secrets in place idempotently', async () => {
    const legacySecret = 'legacy-plaintext-secret-abc';
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          mcpServers: {},
          oauthClients: [
            {
              clientId: 'legacy-client',
              clientSecret: legacySecret,
              name: 'Legacy Client',
              redirectUris: ['https://app.example/cb'],
              grants: ['authorization_code'],
            },
            {
              clientId: 'public-client',
              name: 'Public Client',
              redirectUris: ['https://app.example/cb'],
              grants: ['authorization_code'],
            },
          ],
        },
        null,
        2,
      ),
    );
    clearSettingsCache();

    const dao = new OAuthClientDaoImpl();
    // Works even before startup migration
    expect(await dao.validateCredentials('legacy-client', legacySecret)).toBe(true);
    expect(await dao.validateCredentials('public-client')).toBe(true);

    // Migrate in place
    expect(await dao.hashLegacySecrets()).toBe(1);
    expect(await dao.hashLegacySecrets()).toBe(0);

    const rawFile = fs.readFileSync(settingsPath, 'utf8');
    expect(rawFile).not.toContain(legacySecret);
    expect(rawFile).toContain(hashOAuthCredential(legacySecret));

    // Still authenticates after migration
    expect(await dao.validateCredentials('legacy-client', legacySecret)).toBe(true);
    expect(await dao.validateCredentials('legacy-client', 'wrong')).toBe(false);
    expect(await dao.validateCredentials('public-client')).toBe(true);
  });

  it('stores OAuth access and refresh tokens only as SHA-256 hashes', async () => {
    const dao = new OAuthTokenDaoImpl();
    const rawAccess = 'raw-access-token-xyz';
    const rawRefresh = 'raw-refresh-token-xyz';

    const created = await dao.create({
      accessToken: rawAccess,
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      refreshToken: rawRefresh,
      refreshTokenExpiresAt: new Date(Date.now() + 3_600_000),
      clientId: 'client-1',
      username: 'alice',
      resource: 'https://hub.example/mcp',
    });

    expect(created.accessToken).toBe(rawAccess);
    expect(created.refreshToken).toBe(rawRefresh);

    const rawFile = fs.readFileSync(settingsPath, 'utf8');
    expect(rawFile).not.toContain(rawAccess);
    expect(rawFile).not.toContain(rawRefresh);
    expect(rawFile).toContain(hashOAuthCredential(rawAccess));
    expect(rawFile).toContain(hashOAuthCredential(rawRefresh));

    const byAccess = await dao.findByAccessToken(rawAccess);
    expect(byAccess?.accessToken).toBeUndefined();
    expect(byAccess?.accessTokenHash).toBe(hashOAuthCredential(rawAccess));
    expect(await dao.findByRefreshToken(rawRefresh)).toMatchObject({
      refreshTokenHash: hashOAuthCredential(rawRefresh),
      username: 'alice',
    });
    expect(await dao.isAccessTokenValid(rawAccess)).toBe(true);
    expect(await dao.isRefreshTokenValid(rawRefresh)).toBe(true);

    // Revoke by user + client removes only matching client tokens
    await dao.create({
      accessToken: 'other-client-access',
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      clientId: 'client-2',
      username: 'alice',
    });
    expect(await dao.revokeUserClientTokens('alice', 'client-1')).toBe(1);
    expect(await dao.findByAccessToken(rawAccess)).toBeNull();
    expect(await dao.findByAccessToken('other-client-access')).not.toBeNull();
  });

  it('migrates legacy plaintext tokens in place idempotently and preserves active refresh tokens on cleanup', async () => {
    const legacyAccess = 'legacy-access-token-999';
    const legacyRefresh = 'legacy-refresh-token-999';
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          mcpServers: {},
          oauthTokens: [
            {
              accessToken: legacyAccess,
              accessTokenExpiresAt: new Date(Date.now() - 10_000).toISOString(), // expired access
              refreshToken: legacyRefresh,
              refreshTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), // live refresh
              clientId: 'client-1',
              username: 'alice',
            },
          ],
        },
        null,
        2,
      ),
    );
    clearSettingsCache();

    const dao = new OAuthTokenDaoImpl();
    expect(await dao.findByRefreshToken(legacyRefresh)).not.toBeNull();

    expect(await dao.hashLegacyTokens()).toBe(1);
    expect(await dao.hashLegacyTokens()).toBe(0);

    const rawFile = fs.readFileSync(settingsPath, 'utf8');
    expect(rawFile).not.toContain(legacyAccess);
    expect(rawFile).not.toContain(legacyRefresh);
    expect(rawFile).toContain(hashOAuthCredential(legacyAccess));
    expect(rawFile).toContain(hashOAuthCredential(legacyRefresh));

    // cleanupExpired keeps hashed token whose refresh token is still unexpired
    expect(await dao.cleanupExpired()).toBe(0);
    expect(await dao.findByRefreshToken(legacyRefresh)).not.toBeNull();
    expect(await dao.revokeToken(legacyRefresh)).toBe(true);
    expect(await dao.findByRefreshToken(legacyRefresh)).toBeNull();
  });
});

describe('Database OAuth repositories store hashes and migrate legacy rows in place', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('OAuthClientRepository hashes secrets on create and migrates legacy rows', async () => {
    const repo = new OAuthClientRepository();
    const rawSecret = 'db-client-secret';

    await repo.create({
      clientId: 'db-client',
      clientSecret: rawSecret,
      name: 'DB Client',
      redirectUris: ['https://app.example/cb'],
      grants: ['authorization_code'],
    });

    expect(mockClientRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'db-client',
        clientSecret: null,
        clientSecretHash: hashOAuthCredential(rawSecret),
      }),
    );

    mockClientRepo.find.mockResolvedValueOnce([
      { id: '1', clientId: 'legacy', clientSecret: 'old-secret', clientSecretHash: null },
      { id: '2', clientId: 'already', clientSecret: null, clientSecretHash: 'h'.repeat(64) },
    ]);
    mockClientRepo.update.mockResolvedValueOnce({ affected: 1 });
    expect(await repo.hashLegacySecrets()).toBe(1);
    expect(mockClientRepo.update).toHaveBeenCalledWith(
      { id: '1', clientSecret: 'old-secret' },
      { clientSecret: null, clientSecretHash: hashOAuthCredential('old-secret') },
    );
  });

  it('OAuthTokenRepository hashes tokens on create, queries by hash with legacy fallback, and migrates legacy rows', async () => {
    const repo = new OAuthTokenRepository();
    const rawAccess = 'db-access-token';
    const rawRefresh = 'db-refresh-token';

    await repo.create({
      accessToken: rawAccess,
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      refreshToken: rawRefresh,
      refreshTokenExpiresAt: new Date(Date.now() + 3_600_000),
      clientId: 'db-client',
      username: 'alice',
    });

    expect(mockTokenRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        accessToken: null,
        accessTokenHash: hashOAuthCredential(rawAccess),
        refreshToken: null,
        refreshTokenHash: hashOAuthCredential(rawRefresh),
      }),
    );

    mockTokenRepo.findOne.mockResolvedValueOnce(null);
    await repo.findByAccessToken(rawAccess);
    expect(mockTokenRepo.findOne).toHaveBeenCalledWith({
      where: [
        { accessTokenHash: hashOAuthCredential(rawAccess) },
        { accessToken: rawAccess, accessTokenHash: IsNull() },
      ],
    });

    mockTokenRepo.find.mockResolvedValueOnce([
      {
        id: 't1',
        accessToken: 'legacy-access',
        accessTokenHash: null,
        refreshToken: 'legacy-refresh',
        refreshTokenHash: null,
      },
      {
        id: 't2',
        accessToken: null,
        accessTokenHash: 'a'.repeat(64),
        refreshToken: null,
        refreshTokenHash: 'r'.repeat(64),
      },
    ]);
    expect(await repo.hashLegacyTokens()).toBe(1);
    expect(mockTokenRepo.update).toHaveBeenCalledWith(
      { id: 't1' },
      {
        accessToken: null,
        accessTokenHash: hashOAuthCredential('legacy-access'),
        refreshToken: null,
        refreshTokenHash: hashOAuthCredential('legacy-refresh'),
      },
    );

    mockTokenRepo.delete.mockResolvedValueOnce({ affected: 2 });
    expect(await repo.revokeUserClientTokens('alice', 'db-client')).toBe(2);
    expect(mockTokenRepo.delete).toHaveBeenCalledWith({
      username: 'alice',
      clientId: 'db-client',
    });
  });
});
