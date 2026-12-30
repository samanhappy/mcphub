import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BearerKeyDaoImpl } from './BearerKeyDao.js';
import { clearSettingsCache } from '../config/index.js';
import { RequestContextService } from '../services/requestContextService.js';
import { hashBearerToken, maskBearerKey } from '../utils/bearerKeyToken.js';

describe('BearerKeyDaoImpl token hashing', () => {
  let settingsPath: string;
  const original = process.env.MCPHUB_SETTING_PATH;
  const read = () => JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const base = { name: 'k', enabled: true, kind: 'system' as const, accessType: 'all' as const };

  beforeEach(() => {
    settingsPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bearer-')), 'settings.json');
    process.env.MCPHUB_SETTING_PATH = settingsPath;
    fs.writeFileSync(settingsPath, JSON.stringify({ mcpServers: {}, bearerKeys: [] }));
    clearSettingsCache();
  });
  afterAll(() => {
    process.env.MCPHUB_SETTING_PATH = original;
  });

  it('stores only the hash and prefix, returns the raw token once, and finds by token', async () => {
    const dao = new BearerKeyDaoImpl();
    const created = await dao.create({ ...base, token: 'mcphub_secret123' });

    expect(created.token).toBe('mcphub_secret123');
    const stored = read().bearerKeys[0];
    expect(stored.token).toBeUndefined();
    expect(stored.tokenHash).toBe(hashBearerToken('mcphub_secret123'));
    expect(JSON.stringify(read())).not.toContain('secret123');

    expect((await dao.findByToken('mcphub_secret123'))?.id).toBe(created.id);
    expect(await dao.findByToken('mcphub_secret124')).toBeUndefined();
    expect(maskBearerKey((await dao.findById(created.id))!)).toBe('mcphu...');
  });

  it('treats a stored non-boolean enabled as disabled', async () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        mcpServers: {},
        bearerKeys: [
          { id: 'string-false', ...base, enabled: 'false', token: 'mcphub_stringfalse' },
          { id: 'string-true', ...base, enabled: 'true', token: 'mcphub_stringtrue' },
          { id: 'one', ...base, enabled: 1, token: 'mcphub_one' },
          { id: 'missing', name: 'k', kind: 'system', accessType: 'all', token: 'mcphub_missing' },
          { id: 'on', ...base, enabled: true, token: 'mcphub_on' },
        ],
      }),
    );
    clearSettingsCache();
    const dao = new BearerKeyDaoImpl();

    expect((await dao.findEnabled()).map((key) => key.id)).toEqual(['on']);
    expect((await dao.findById('string-false'))?.enabled).toBe(false);
    expect((await dao.findAll()).map((key) => key.enabled)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  it('rewrites excluded server names when a server is renamed', async () => {
    const dao = new BearerKeyDaoImpl();
    await dao.create({
      ...base,
      accessType: 'exclude',
      token: 'mcphub_exclude123',
      allowedServers: ['keep-server'],
      excludedServers: ['old-server'],
      excludedGroups: ['blocked-group'],
    });

    expect(await dao.updateServerName('old-server', 'new-server')).toBe(1);

    const stored = (await dao.findAll())[0];
    expect(stored.excludedServers).toEqual(['new-server']);
    expect(stored.excludedGroups).toEqual(['blocked-group']);
    expect(stored.allowedServers).toEqual(['keep-server']);
  });

  it('hashes legacy plaintext keys without breaking them', async () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        mcpServers: {},
        bearerKeys: [{ id: '1', ...base, token: 'legacy-token-value' }],
      }),
    );
    clearSettingsCache();
    const dao = new BearerKeyDaoImpl();

    expect((await dao.findByToken('legacy-token-value'))?.id).toBe('1'); // before migration
    expect(await dao.hashLegacyTokens()).toBe(1);
    expect(await dao.hashLegacyTokens()).toBe(0);
    expect(JSON.stringify(read())).not.toContain('legacy-token-value');
    expect((await dao.findByToken('legacy-token-value'))?.id).toBe('1'); // after migration
  });

  it('honors disabled legacy keys during read-only lookup without caching a migration', async () => {
    const routing = { enableBearerAuth: false, bearerAuthKey: 'disabled-key' };
    fs.writeFileSync(settingsPath, JSON.stringify({ systemConfig: { routing } }));
    const dao = new BearerKeyDaoImpl();
    const context = RequestContextService.getInstance();
    await expect(context.runAsReadOnlyPreview(() => dao.findEnabled())).resolves.toEqual([]);
    expect(read()).toEqual({ systemConfig: { routing } });
    await expect(dao.findEnabled()).resolves.toEqual([]);
    expect(read().bearerKeys).toMatchObject([{ enabled: false }]);
    expect(read().systemConfig.routing.bearerAuthKey).toBe('');
  });

  it('does not leave the legacy routing.bearerAuthKey behind', async () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        mcpServers: {},
        systemConfig: { routing: { enableBearerAuth: true, bearerAuthKey: 'old-routing-key' } },
      }),
    );
    clearSettingsCache();
    const dao = new BearerKeyDaoImpl();

    expect((await dao.findByToken('old-routing-key'))?.name).toBe('default');
    expect(JSON.stringify(read())).not.toContain('old-routing-key');
  });

  it('clears a legacy routing.bearerAuthKey left by an older version at startup', async () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        mcpServers: {},
        bearerKeys: [],
        systemConfig: { routing: { bearerAuthKey: 'left-behind-key' } },
      }),
    );
    clearSettingsCache();
    await new BearerKeyDaoImpl().hashLegacyTokens();
    expect(JSON.stringify(read())).not.toContain('left-behind-key');
  });
});
