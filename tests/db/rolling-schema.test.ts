import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DataSource } from 'typeorm';
import { Group } from '../../src/db/entities/Group.js';
import { OAuthClient } from '../../src/db/entities/OAuthClient.js';
import { OAuthToken } from '../../src/db/entities/OAuthToken.js';
import { SystemConfig } from '../../src/db/entities/SystemConfig.js';
import { OAuthClientDaoDbImpl } from '../../src/dao/OAuthClientDaoDbImpl.js';
import { OAuthTokenDaoDbImpl } from '../../src/dao/OAuthTokenDaoDbImpl.js';
import { hashOAuthCredential } from '../../src/utils/oauthCredentialHash.js';

let mockSource: DataSource;
jest.mock('../../src/db/connection.js', () => ({ getAppDataSource: () => mockSource }));

const postgresTest = process.env.MCPHUB_TEST_PG_PORT ? test : test.skip;

postgresTest('schema setup preserves v1.3.15 settings for old replicas and rollback', async () => {
  const schema = 'rolling_' + randomUUID().replaceAll('-', '');
  const db = await new DataSource({
    type: 'postgres',
    host: '127.0.0.1',
    port: Number(process.env.MCPHUB_TEST_PG_PORT),
    username: 'mcphub_test',
    password: 'mcphub_test',
    database: 'mcphub_test',
    schema,
    entities: [Group, SystemConfig],
  }).initialize();
  try {
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.synchronize();
    // Reproduce the two schema differences independently of the current entity metadata.
    const settings = `"${schema}".system_config`;
    await db.query(`ALTER TABLE "${schema}".groups DROP COLUMN "pluginName"`);
    await db.query(`ALTER TABLE ${settings} ADD COLUMN IF NOT EXISTS "mcpRouter" text`);
    const legacy = JSON.stringify({ enabled: true });
    await db.query(`INSERT INTO ${settings} (id, "mcpRouter") VALUES ('default', $1)`, [legacy]);

    await db.synchronize();
    const groups = db.getRepository(Group);
    await groups.save({ name: 'team', servers: [], pluginName: 'team-plugin' });
    expect((await groups.findOneByOrFail({ name: 'team' })).pluginName).toBe('team-plugin');
    const configs = db.getRepository(SystemConfig);
    const config = await configs.findOneByOrFail({ id: 'default' });
    expect(config).not.toHaveProperty('legacyMcpRouter', expect.anything());
    config.dashboardName = 'Updated';
    await configs.save(config);
    await db.synchronize();
    expect(await db.query(`SELECT "mcpRouter", "dashboardName" FROM ${settings}`)).toEqual([
      { mcpRouter: legacy, dashboardName: 'Updated' },
    ]);

    // An unpatched v1.4.0 setup already removed the column.
    await db.query(`ALTER TABLE ${settings} DROP COLUMN "mcpRouter"`);
    await db.synchronize();
    expect(await db.query(`SELECT "mcpRouter", "dashboardName" FROM ${settings}`)).toEqual([
      { mcpRouter: null, dashboardName: 'Updated' },
    ]);
  } finally {
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).finally(() => db.destroy());
  }
});

postgresTest('OAuth credentials stay usable by older versions until hashing is enabled', async () => {
  const schema = 'oauth_' + randomUUID().replaceAll('-', '');
  const db = await new DataSource({
    type: 'postgres',
    host: '127.0.0.1',
    port: Number(process.env.MCPHUB_TEST_PG_PORT),
    username: 'mcphub_test',
    password: 'mcphub_test',
    database: 'mcphub_test',
    schema,
    entities: [OAuthClient, OAuthToken],
  }).initialize();
  mockSource = db;
  const previousSetting = process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS;
  // The only columns versions without hash support read.
  const legacySecrets = async () =>
    Object.fromEntries(
      (
        await db.query(`SELECT client_id, client_secret FROM "${schema}".oauth_clients`)
      ).map((row: { client_id: string; client_secret: string | null }) => [
        row.client_id,
        row.client_secret,
      ]),
    );
  const legacyTokens = () =>
    db.query(
      `SELECT access_token, refresh_token FROM "${schema}".oauth_tokens ORDER BY access_token`,
    );
  const client = (clientId: string, clientSecret: string) => ({
    clientId,
    clientSecret,
    name: clientId,
    redirectUris: ['https://client.example/callback'],
    grants: ['authorization_code', 'refresh_token'],
  });
  const token = (name: string) => ({
    accessToken: `access-${name}`,
    accessTokenExpiresAt: new Date(Date.now() + 60_000),
    refreshToken: `refresh-${name}`,
    refreshTokenExpiresAt: new Date(Date.now() + 3_600_000),
    clientId: 'old',
    username: 'alice',
  });
  try {
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.synchronize();
    // Restore the previous release's schema and populate it as that release would.
    await db.query(`ALTER TABLE "${schema}".oauth_clients DROP COLUMN client_secret_hash`);
    await db.query(
      `ALTER TABLE "${schema}".oauth_tokens DROP COLUMN access_token_hash, DROP COLUMN refresh_token_hash, ALTER COLUMN access_token SET NOT NULL`,
    );
    await db.query(
      `INSERT INTO "${schema}".oauth_clients (client_id, client_secret, name, redirect_uris, grants)
       SELECT id, 'secret-' || id, id, '["https://client.example/callback"]', '["authorization_code"]'
       FROM unnest(ARRAY['old', 'rotated']) AS id`,
    );
    await db.query(
      `INSERT INTO "${schema}".oauth_tokens (access_token, access_token_expires_at, refresh_token, refresh_token_expires_at, client_id, username)
       VALUES ('access-old', now() + interval '1 hour', 'refresh-old', now() + interval '1 day', 'old', 'alice')`,
    );

    const migrations = [
      fs.readFileSync(
        path.join(process.cwd(), 'docs/migrations/0022-oauth-credential-hash.sql'),
        'utf8',
      ),
      fs.readFileSync(
        path.join(process.cwd(), 'docs/migrations/0024-oauth-token-replay-revocation.sql'),
        'utf8',
      ),
    ];
    for (let run = 0; run < 2; run++) {
      await db.transaction(async (manager) => {
        await manager.query(`SET LOCAL search_path TO "${schema}"`);
        for (const migration of migrations) {
          await manager.query(migration);
        }
      });
    }
    // The manual migration produces exactly the schema TypeORM expects.
    expect((await db.driver.createSchemaBuilder().log()).upQueries).toEqual([]);

    const clients = new OAuthClientDaoDbImpl();
    const tokens = new OAuthTokenDaoDbImpl();
    delete process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS;
    await clients.create(client('new', 'secret-new'));
    await clients.update('rotated', { clientSecret: 'secret-rotated-2' });
    await tokens.create(token('new'));
    expect(await legacySecrets()).toEqual({
      old: 'secret-old',
      new: 'secret-new',
      rotated: 'secret-rotated-2',
    });
    expect(await legacyTokens()).toEqual([
      { access_token: 'access-new', refresh_token: 'refresh-new' },
      { access_token: 'access-old', refresh_token: 'refresh-old' },
    ]);
    expect(await clients.validateCredentials('new', 'secret-new')).toBe(true);
    expect(await clients.validateCredentials('rotated', 'secret-rotated')).toBe(false);
    expect(await tokens.findByAccessToken('access-old')).not.toBeNull();
    expect(await tokens.findByRefreshToken('refresh-new')).not.toBeNull();

    // Hashing enabled: new writes are hashed and existing rows converted.
    process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS = 'true';
    await clients.create(client('hashed', 'secret-hashed'));
    await tokens.create(token('hashed'));
    expect([await clients.hashLegacySecrets(), await tokens.hashLegacyTokens()]).toEqual([3, 2]);
    expect([await clients.hashLegacySecrets(), await tokens.hashLegacyTokens()]).toEqual([0, 0]);
    expect(Object.values(await legacySecrets())).toEqual([null, null, null, null]);
    expect(await legacyTokens()).toEqual(
      Array(3).fill({ access_token: null, refresh_token: null }),
    );
    for (const name of ['old', 'new', 'hashed']) {
      expect(await clients.validateCredentials(name, `secret-${name}`)).toBe(true);
      expect(await clients.validateCredentials(name, 'wrong')).toBe(false);
      expect(await tokens.findByAccessToken(`access-${name}`)).not.toBeNull();
      expect(await tokens.findByRefreshToken(`refresh-${name}`)).not.toBeNull();
      expect(await tokens.findByAccessToken(hashOAuthCredential(`access-${name}`))).toBeNull();
    }

    // An older version rotates a hashed client during a rollback; the newer secret wins.
    await db.query(
      `UPDATE "${schema}".oauth_clients SET client_secret = 'secret-rollback' WHERE client_id = 'old'`,
    );
    for (let run = 0; run < 2; run++) {
      expect(await clients.validateCredentials('old', 'secret-rollback')).toBe(true);
      expect(await clients.validateCredentials('old', 'secret-old')).toBe(false);
      await clients.hashLegacySecrets();
    }

    // A secret rotated while the conversion is running is not overwritten.
    await db.query(
      `UPDATE "${schema}".oauth_clients SET client_secret = 'secret-before', client_secret_hash = NULL WHERE client_id = 'new'`,
    );
    const repository = db.getRepository(OAuthClient);
    const update = repository.update.bind(repository);
    const spy = jest.spyOn(repository, 'update').mockImplementationOnce(async (...args) => {
      await clients.update('new', { clientSecret: 'secret-after' });
      return update(...args);
    });
    expect(await new OAuthClientDaoDbImpl().hashLegacySecrets()).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(await clients.validateCredentials('new', 'secret-after')).toBe(true);
    expect(await clients.validateCredentials('new', 'secret-before')).toBe(false);
  } finally {
    if (previousSetting === undefined) delete process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS;
    else process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS = previousSetting;
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).finally(() => db.destroy());
  }
});
