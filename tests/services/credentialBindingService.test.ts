import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CredentialBindingDaoImpl } from '../../src/dao/CredentialBindingDao.js';
import {
  getCredentialBindingStatus,
  saveCredentialBinding,
  resolveCredentialBinding,
  deleteCredentialBindings,
  copyCredentialBindings,
  copyPersonalCredentialBinding,
  decryptCredentialValues,
  credentialBindingEvents,
  missingCredentialError,
} from '../../src/services/credentialBindingService.js';
import { validateCredentialTemplate } from '../../src/utils/credentialTemplate.js';
import { presentServerForPrincipal } from '../../src/services/serverConfigPresenter.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { initI18n } from '../../src/utils/i18n.js';
import type { ServerConfig } from '../../src/types/index.js';

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getCredentialBindingDao: () => new CredentialBindingDaoImpl(),
}));
const stdio: ServerConfig = {
  type: 'stdio',
  command: 'node',
  owner: 'admin',
  visibility: 'public',
  env: { PERSONAL_KEY: 'org-secret' },
  credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY', label: 'Personal key' }],
};
let directory: string;
const originalPath = process.env.MCPHUB_SETTING_PATH;
const originalKey = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
const originalUseDb = process.env.USE_DB;
const originalDbUrl = process.env.DB_URL;

beforeAll(async () => {
  await initI18n();
});

beforeEach(() => {
  process.env.USE_DB = 'false';
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-credentials-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
  if (originalUseDb === undefined) delete process.env.USE_DB;
  else process.env.USE_DB = originalUseDb;
  if (originalDbUrl === undefined) delete process.env.DB_URL;
  else process.env.DB_URL = originalDbUrl;
  if (originalPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = originalPath;
  if (originalKey === undefined) delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  else process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = originalKey;
});

test('encrypts at rest, isolates email principals, and returns status only', async () => {
  await Promise.all(
    ['alice@example.com', 'bob@example.com'].map((user) =>
      saveCredentialBinding('shared', user, stdio, { 'env.PERSONAL_KEY': `${user}-sentinel` }),
    ),
  );
  const file = `${process.env.MCPHUB_SETTING_PATH}.credentials.json`;
  expect(fs.readFileSync(file, 'utf8')).not.toContain('-sentinel');
  if (process.platform !== 'win32') {
    // Windows has no POSIX permission bits; Node reports 0o666 for every regular file.
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  }
  expect(
    (await resolveCredentialBinding('shared', 'alice@example.com', stdio)).config.env?.PERSONAL_KEY,
  ).toBe('alice@example.com-sentinel');
  expect(
    (await resolveCredentialBinding('shared', 'bob@example.com', stdio)).config.env?.PERSONAL_KEY,
  ).toBe('bob@example.com-sentinel');
  expect(await getCredentialBindingStatus('shared', 'alice@example.com', stdio)).toEqual({
    configured: true,
    configuredSlots: ['env.PERSONAL_KEY'],
    updatedAt: expect.any(String),
  });
  expect(presentServerForPrincipal(stdio, { username: 'alice@example.com' }).data).toEqual(
    expect.objectContaining({
      credentialTemplate: stdio.credentialTemplate,
      configRestricted: true,
    }),
  );
  expect(
    presentServerForPrincipal(stdio, { username: 'alice@example.com' }).data,
  ).not.toHaveProperty('env');
});

test.each([
  ['personal-key-abcd', '••••abcd'],
  ['a', '••••'],
  ['ab', '••••b'],
  ['abc', '••••c'],
  ['abcd', '••••d'],
  ['abcde', '••••de'],
  ['abcdefgh', '••••gh'],
  ['abcdefghi', '••••fghi'],
  ['🔑🔒🔐🗝', '••••🗝'],
])(
  'returns masked previews only when requested: %s',
  async (value, preview) => {
    await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': value });
    expect(await getCredentialBindingStatus('shared', 'alice', stdio)).not.toHaveProperty(
      'valuePreviews',
    );
    const status = await getCredentialBindingStatus('shared', 'alice', stdio, true);
    expect(status).toHaveProperty('valuePreviews', {
      'env.PERSONAL_KEY': preview,
    });
    expect(JSON.stringify(status)).not.toContain(`"${value}"`);
    await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'replacement-WXYZ' });
    expect(await getCredentialBindingStatus('shared', 'alice', stdio, true)).toHaveProperty(
      'valuePreviews',
      { 'env.PERSONAL_KEY': '••••WXYZ' },
    );
    await deleteCredentialBindings({ serverName: 'shared', username: 'alice' });
    expect(await getCredentialBindingStatus('shared', 'alice', stdio, true)).toHaveProperty(
      'valuePreviews',
      {},
    );
  },
);

test('requires all declared slots without implicit organization fallback', async () => {
  await expect(resolveCredentialBinding('shared', 'alice', stdio)).rejects.toThrow('Credentials');
  for (const values of [
    {},
    { 'env.PERSONAL_KEY': '' },
    { 'env.PERSONAL_KEY': 'value', 'env.EXTRA': 'bad' },
  ]) {
    await expect(saveCredentialBinding('shared', 'alice', stdio, values)).rejects.toThrow();
  }
  await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'first' });
  await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'second' });
  expect((await resolveCredentialBinding('shared', 'alice', stdio)).config.env?.PERSONAL_KEY).toBe(
    'second',
  );
  await deleteCredentialBindings({ serverName: 'shared', username: 'alice' });
  await expect(resolveCredentialBinding('shared', 'alice', stdio)).rejects.toThrow('Credentials');
});

test('localizes missing credential guidance from the request language', async () => {
  const context = RequestContextService.getInstance();
  await context.runWithCustomRequestContext(
    { headers: { 'accept-language': 'zh-CN,zh;q=0.9' } },
    async () => {
      expect(missingCredentialError('amap').message).toBe(
        '服务器“amap”需要个人凭据。请在控制台 → 凭据中绑定所有必需字段。',
      );
    },
  );
});

test('authenticates ciphertext against both server and principal', async () => {
  const dao = new CredentialBindingDaoImpl();
  await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' });
  const binding = (await dao.get('shared', 'alice'))!;
  await dao.save({ ...binding, username: 'bob' });
  await expect(resolveCredentialBinding('shared', 'bob', stdio)).rejects.toThrow(
    'Unable to unlock',
  );
  await dao.save({ ...binding, serverName: 'other' });
  await expect(resolveCredentialBinding('other', 'alice', stdio)).rejects.toThrow(
    'Unable to unlock',
  );
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  await expect(resolveCredentialBinding('shared', 'alice', stdio)).rejects.toThrow(
    'Unable to unlock',
  );
});

test('re-encrypts bindings under the new name when a server is renamed', async () => {
  const dao = new CredentialBindingDaoImpl();
  await saveCredentialBinding('old', 'alice', stdio, { 'env.PERSONAL_KEY': 'alice-secret' });
  await saveCredentialBinding('old', 'bob', stdio, { 'env.PERSONAL_KEY': 'bob-secret' });
  await saveCredentialBinding('other', 'alice', stdio, { 'env.PERSONAL_KEY': 'other-secret' });
  const before = (await dao.get('old', 'alice'))!;
  const invalidated: unknown[] = [];
  const listener = (filter: unknown) => invalidated.push(filter);
  credentialBindingEvents.on('invalidate', listener);
  try {
    await copyCredentialBindings('old', 'new');
  } finally {
    credentialBindingEvents.off('invalidate', listener);
  }

  // The originals stay until the caller has renamed the server
  expect((await dao.listUsernames('old')).sort()).toEqual(['alice', 'bob']);
  expect((await dao.listUsernames('new')).sort()).toEqual(['alice', 'bob']);
  for (const username of ['alice', 'bob'])
    expect((await resolveCredentialBinding('new', username, stdio)).config.env?.PERSONAL_KEY).toBe(
      `${username}-secret`,
    );
  expect((await resolveCredentialBinding('other', 'alice', stdio)).config.env?.PERSONAL_KEY).toBe(
    'other-secret',
  );
  const moved = (await dao.get('new', 'alice'))!;
  expect(moved.updatedAt).toBe(before.updatedAt);
  expect(moved.encryptedValues).not.toBe(before.encryptedValues);
  // Still bound to the server name: the copied ciphertext does not open under the old one
  await dao.save({ ...moved, serverName: 'old' });
  await expect(resolveCredentialBinding('old', 'alice', stdio)).rejects.toThrow('Unable to unlock');
  expect(invalidated).toEqual([{ serverName: 'new' }]);
});

test('fails a rename without writing when a binding cannot be decrypted', async () => {
  const dao = new CredentialBindingDaoImpl();
  await saveCredentialBinding('old', 'alice', stdio, { 'env.PERSONAL_KEY': 'alice-secret' });
  // Alice's ciphertext under Bob's name fails authentication
  await dao.save({ ...(await dao.get('old', 'alice'))!, username: 'bob' });

  await expect(copyCredentialBindings('old', 'new')).rejects.toThrow(
    "the credential binding of user 'bob' cannot be decrypted",
  );

  expect(await dao.listUsernames('new')).toEqual([]);
  expect((await dao.listUsernames('old')).sort()).toEqual(['alice', 'bob']);
});

test('keeps the ciphertext when the encryption key is unavailable during a rename', async () => {
  const dao = new CredentialBindingDaoImpl();
  await saveCredentialBinding('old', 'alice', stdio, { 'env.PERSONAL_KEY': 'alice-secret' });
  const stored = (await dao.get('old', 'alice'))!;
  const key = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;

  await expect(copyCredentialBindings('old', 'new')).rejects.toThrow('key is missing');
  expect(await dao.get('old', 'alice')).toEqual(stored);
  expect(await dao.listUsernames('new')).toEqual([]);

  // Restoring the key recovers the binding
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = key;
  await copyCredentialBindings('old', 'new');
  expect((await resolveCredentialBinding('new', 'alice', stdio)).config.env?.PERSONAL_KEY).toBe(
    'alice-secret',
  );
});

test('removes partial copies when saving a binding fails during a rename', async () => {
  const dao = new CredentialBindingDaoImpl();
  await saveCredentialBinding('old', 'alice', stdio, { 'env.PERSONAL_KEY': 'alice-secret' });
  await saveCredentialBinding('old', 'bob', stdio, { 'env.PERSONAL_KEY': 'bob-secret' });
  const save = CredentialBindingDaoImpl.prototype.save;
  let calls = 0;
  const spy = jest.spyOn(CredentialBindingDaoImpl.prototype, 'save').mockImplementation(function (
    this: CredentialBindingDaoImpl,
    binding,
  ) {
    if (++calls === 2) return Promise.reject(new Error('disk full'));
    return save.call(this, binding);
  });
  try {
    await expect(copyCredentialBindings('old', 'new')).rejects.toThrow('disk full');
  } finally {
    spy.mockRestore();
  }

  expect(calls).toBe(2);
  expect(await dao.listUsernames('new')).toEqual([]);
  for (const username of ['alice', 'bob'])
    expect((await resolveCredentialBinding('old', username, stdio)).config.env?.PERSONAL_KEY).toBe(
      `${username}-secret`,
    );
});

test('generates one private persistent key and reuses it after loading a fresh service', async () => {
  delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  await Promise.all(
    ['alice', 'bob'].map((username) =>
      saveCredentialBinding('shared', username, stdio, {
        'env.PERSONAL_KEY': `${username}-secret`,
      }),
    ),
  );
  const keyFile = `${process.env.MCPHUB_SETTING_PATH}.credentials.key`;
  const key = fs.readFileSync(keyFile, 'utf8').trim();
  expect(Buffer.from(key, 'base64')).toHaveLength(32);
  if (process.platform !== 'win32') {
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
  }
  expect(process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY).toBeUndefined();
  await jest.isolateModulesAsync(async () => {
    const fresh = await import('../../src/services/credentialBindingService.js');
    expect(
      (await fresh.resolveCredentialBinding('shared', 'alice', stdio)).config.env?.PERSONAL_KEY,
    ).toBe('alice-secret');
    await fresh.saveCredentialBinding('shared', 'bob', stdio, { 'env.PERSONAL_KEY': 'bob-new' });
  });
  expect(fs.readFileSync(keyFile, 'utf8').trim()).toBe(key);
  expect((await resolveCredentialBinding('shared', 'bob', stdio)).config.env?.PERSONAL_KEY).toBe(
    'bob-new',
  );
  expect(fs.readdirSync(directory).some((name) => name.endsWith('.tmp'))).toBe(false);
});

test('uses an explicit key without creating or overwriting the local key', async () => {
  await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' });
  const keyFile = `${process.env.MCPHUB_SETTING_PATH}.credentials.key`;
  expect(fs.existsSync(keyFile)).toBe(false);
  fs.writeFileSync(keyFile, 'invalid-local-key');
  expect((await resolveCredentialBinding('shared', 'alice', stdio)).config.env?.PERSONAL_KEY).toBe(
    'secret',
  );
  expect(fs.readFileSync(keyFile, 'utf8')).toBe('invalid-local-key');
});

test('uses the winning key when another process creates the file concurrently', async () => {
  delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  const winningKey = randomBytes(32).toString('base64');
  const link = jest.spyOn(fs, 'linkSync').mockImplementationOnce((_source, destination) => {
    fs.writeFileSync(destination, winningKey, { mode: 0o600, flag: 'wx' });
    throw Object.assign(new Error('File exists'), { code: 'EEXIST' });
  });
  try {
    await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' });
  } finally {
    link.mockRestore();
  }
  expect(fs.readFileSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.key`, 'utf8')).toBe(
    winningKey,
  );
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = winningKey;
  expect((await resolveCredentialBinding('shared', 'alice', stdio)).config.env?.PERSONAL_KEY).toBe(
    'secret',
  );
  expect(fs.readdirSync(directory).some((name) => name.endsWith('.tmp'))).toBe(false);
});

test('does not regenerate a missing key when any encrypted bindings already exist', async () => {
  await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' });
  delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  const before = fs.readFileSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.json`, 'utf8');
  await expect(resolveCredentialBinding('shared', 'alice', stdio)).rejects.toThrow('Restore');
  await expect(
    saveCredentialBinding('other-server', 'bob', stdio, { 'env.PERSONAL_KEY': 'new' }),
  ).rejects.toThrow('Restore');
  expect(fs.existsSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.key`)).toBe(false);
  expect(fs.readFileSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.json`, 'utf8')).toBe(
    before,
  );
});

test('fails closed for an invalid explicit key, an invalid key file, or an unwritable key path', async () => {
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = 'invalid';
  await expect(
    saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' }),
  ).rejects.toThrow('MCPHUB_CREDENTIAL_ENCRYPTION_KEY');
  expect(fs.existsSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.json`)).toBe(false);
  delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  const keyFile = `${process.env.MCPHUB_SETTING_PATH}.credentials.key`;
  fs.writeFileSync(keyFile, 'corrupt');
  await expect(
    saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' }),
  ).rejects.toThrow('encryption key');
  expect(fs.readFileSync(keyFile, 'utf8')).toBe('corrupt');
  fs.rmSync(keyFile);
  fs.mkdirSync(keyFile);
  await expect(
    saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' }),
  ).rejects.toThrow('encryption key');
  expect(fs.existsSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.json`)).toBe(false);
});

test.each(['broken', '{}'])('fails closed on corrupted binding storage: %s', async (content) => {
  fs.writeFileSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.json`, content);
  await expect(new CredentialBindingDaoImpl().get('shared', 'alice')).rejects.toThrow();
  delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  await expect(
    saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' }),
  ).rejects.toThrow();
  expect(fs.existsSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.key`)).toBe(false);
});

test('injects literal personal headers and excludes passthrough overrides case-insensitively', async () => {
  const config: ServerConfig = {
    type: 'streamable-http',
    headers: { authorization: 'org' },
    passthroughHeaders: ['AUTHORIZATION', 'x-request-id'],
    credentialTemplate: [{ target: 'headers', name: 'Authorization' }],
  };
  await saveCredentialBinding('http', 'alice', config, {
    'headers.Authorization': 'Bearer ${LITERAL}',
  });
  const resolved = (await resolveCredentialBinding('http', 'alice', config)).config;
  expect(resolved.headers).toEqual({ Authorization: 'Bearer ${LITERAL}' });
  expect(resolved.passthroughHeaders).toEqual(['x-request-id']);
  expect(config.headers).toEqual({ authorization: 'org' });
  await expect(
    saveCredentialBinding('http', 'alice', config, {
      'headers.Authorization': 'bad\r\nx-injected: true',
    }),
  ).rejects.toThrow();
});

test('adds a declared header prefix unless the bound value already carries it', async () => {
  const config: ServerConfig = {
    type: 'streamable-http',
    credentialTemplate: [
      { target: 'headers', name: 'Authorization', prefix: 'Bearer ' },
      { target: 'headers', name: 'X-Token', prefix: 'Token=' },
    ],
  };
  await saveCredentialBinding('http', 'alice', config, {
    'headers.Authorization': 'squ_alice',
    'headers.X-Token': 'plain',
  });
  await saveCredentialBinding('http', 'bob', config, {
    'headers.Authorization': 'bearer squ_bob',
    'headers.X-Token': 'Token=already',
  });
  expect((await resolveCredentialBinding('http', 'alice', config)).config.headers).toEqual({
    Authorization: 'Bearer squ_alice',
    'X-Token': 'Token=plain',
  });
  expect((await resolveCredentialBinding('http', 'bob', config)).config.headers).toEqual({
    Authorization: 'bearer squ_bob',
    'X-Token': 'Token=already',
  });
  // The binding stores the values as entered; the prefix is applied only when resolving.
  expect((await getCredentialBindingStatus('http', 'alice', config, true)).valuePreviews).toEqual({
    'headers.Authorization': '••••lice',
    'headers.X-Token': '••••in',
  });
});

test('accepts a prefix only on header slots and only as visible ASCII', () => {
  const http = (slot: object) =>
    validateCredentialTemplate({
      type: 'streamable-http',
      credentialTemplate: [{ target: 'headers', name: 'Authorization', ...slot } as never],
    });
  expect(http({ prefix: 'Bearer ' })).toEqual([
    { target: 'headers', name: 'Authorization', prefix: 'Bearer ' },
  ]);
  for (const prefix of ['', ' Bearer', 'Bearer\r\n', 'Bé ', 'x'.repeat(65), 42]) {
    expect(() => http({ prefix })).toThrow('Invalid credential slot');
  }
  expect(() =>
    validateCredentialTemplate({
      ...stdio,
      credentialTemplate: [{ target: 'env', name: 'KEY', prefix: 'Bearer ' }],
    }),
  ).toThrow('Invalid credential slot');
  expect(() =>
    validateCredentialTemplate({
      type: 'streamable-http',
      url: 'https://{{url.region}}.example.com/mcp',
      credentialTemplate: [{ target: 'url', name: 'region', allowed: ['eu'], prefix: 'x' }],
    }),
  ).toThrow('Invalid credential slot');
});

test('rejects values embedded in templates, duplicate headers, and wrong transport slots', () => {
  const http = {
    type: 'sse' as const,
    credentialTemplate: [{ target: 'headers' as const, name: 'Authorization' }],
  };
  expect(validateCredentialTemplate({ ...http, oauth: {} })).toEqual(http.credentialTemplate);
  expect(() =>
    validateCredentialTemplate({ ...http, oauth: { clientId: 'shared-client' } }),
  ).toThrow('OAuth');
  expect(() =>
    validateCredentialTemplate({
      ...stdio,
      credentialTemplate: [{ target: 'env', name: 'KEY', value: 'secret' } as never],
    }),
  ).toThrow();
  expect(() =>
    validateCredentialTemplate({
      type: 'sse',
      credentialTemplate: [
        { target: 'headers', name: 'X-Key' },
        { target: 'headers', name: 'x-key' },
      ],
    }),
  ).toThrow('Duplicate');
  expect(() =>
    validateCredentialTemplate({
      ...stdio,
      credentialTemplate: [{ target: 'headers', name: 'key' }],
    }),
  ).toThrow();
});

test('validates args slots and their references independently of env slots', () => {
  const config: ServerConfig = {
    ...stdio,
    args: ['--key={{args.KEY}}', '{{args.KEY}}'],
    credentialTemplate: [
      { target: 'env', name: 'KEY' },
      { target: 'args', name: 'KEY' },
    ],
  };
  expect(validateCredentialTemplate(config)).toEqual(config.credentialTemplate);
  for (const args of [[], ['{{args.UNKNOWN}}'], ['{{args.bad-name}}'], ['{{args.KEY']]) {
    expect(() => validateCredentialTemplate({ ...config, args })).toThrow();
  }
  expect(() => validateCredentialTemplate({ ...config, type: 'sse' })).toThrow();
  expect(() => validateCredentialTemplate({ ...config, credentialTemplate: undefined })).toThrow();
});

const regionalHttp: ServerConfig = {
  type: 'streamable-http',
  url: 'https://mcp.{{url.region}}.example.com/{{url.tenant}}/mcp',
  credentialTemplate: [
    { target: 'url', name: 'region', allowed: ['us', 'eu'] },
    { target: 'url', name: 'tenant', allowed: ['team_a', 'team-b'] },
    { target: 'headers', name: 'X-Key' },
  ],
};

test('isolates URL selections, preserves metadata and retires narrowed choices', async () => {
  for (const [user, region] of [
    ['alice', 'us'],
    ['bob', 'eu'],
  ]) {
    await saveCredentialBinding('regional', user, regionalHttp, {
      'url.region': region,
      'url.tenant': 'team_a',
      'headers.X-Key': user,
    });
    const resolved = await resolveCredentialBinding('regional', user, regionalHttp);
    expect(resolved.config.url).toBe(`https://mcp.${region}.example.com/team_a/mcp`);
    expect(resolved.config.headers?.['X-Key']).toBe(user);
  }
  expect(presentServerForPrincipal(regionalHttp, { username: 'alice' }).data).toHaveProperty(
    'credentialTemplate',
    regionalHttp.credentialTemplate,
  );
  const narrowed: ServerConfig = {
    ...regionalHttp,
    credentialTemplate: regionalHttp.credentialTemplate!.map((slot) =>
      slot.name === 'region' ? { ...slot, allowed: ['eu'] } : slot,
    ),
  };
  await expect(resolveCredentialBinding('regional', 'alice', narrowed)).rejects.toThrow();
  expect(await getCredentialBindingStatus('regional', 'alice', narrowed)).toMatchObject({
    configured: false,
  });
  await expect(
    saveCredentialBinding('regional', 'alice', narrowed, {
      'url.region': 'us',
      'url.tenant': 'team_a',
      'headers.X-Key': 'key',
    }),
  ).rejects.toThrow();
  expect(regionalHttp.url).toContain('{{url.region}}');
});

test.each(['https://{{url.region}}.example.com/mcp', 'https://example.com/{{url.region}}/mcp'])(
  'accepts complete URL components: %s',
  (url) => {
    expect(
      validateCredentialTemplate({
        ...regionalHttp,
        url,
        credentialTemplate: [regionalHttp.credentialTemplate![0]],
      }),
    ).toEqual([regionalHttp.credentialTemplate![0]]);
  },
);

test.each([
  'https://prefix-{{url.region}}.example.com/mcp',
  'https://example.com/prefix-{{url.region}}',
  '{{url.region}}://example.com/mcp',
  'https://example.com:{{url.region}}/mcp',
  'https://{{url.region}}@example.com/mcp',
  'https://example.com/?region={{url.region}}',
  'https://example.com/#{{url.region}}',
  'https://example.com/{{url.missing}}',
  'https://example.com/{{url.region',
  'https://example.com/mcp',
])('rejects unsafe or unused URL references: %s', (url) => {
  expect(() =>
    validateCredentialTemplate({
      ...regionalHttp,
      url,
      credentialTemplate: [regionalHttp.credentialTemplate![0]],
    }),
  ).toThrow();
});

test.each(['..', '.', 'a/b', 'a\\b', '%2f', '%2e%2e', 'a?b', 'a#b', '', 'a@b'])(
  'rejects structural path values: %s',
  (value) => {
    expect(() =>
      validateCredentialTemplate({
        type: 'sse',
        url: 'https://example.com/{{url.region}}',
        credentialTemplate: [{ target: 'url', name: 'region', allowed: [value] }],
      }),
    ).toThrow();
  },
);

test.each(['a.b', '-us', 'us-', 'a_b', 'a:80', 'a@b'])(
  'rejects invalid host labels: %s',
  (value) => {
    expect(() =>
      validateCredentialTemplate({
        type: 'sse',
        url: 'https://{{url.region}}.example.com',
        credentialTemplate: [{ target: 'url', name: 'region', allowed: [value] }],
      }),
    ).toThrow();
  },
);

test.each([undefined, [], ['us', 'us'], ['us', 1], Array(257).fill('us')])(
  'requires a bounded non-empty unique URL allowlist: %j',
  (allowed) => {
    expect(() =>
      validateCredentialTemplate({
        type: 'sse',
        url: 'https://example.com/{{url.region}}',
        credentialTemplate: [{ target: 'url', name: 'region', allowed } as never],
      }),
    ).toThrow();
  },
);

test('keeps URL names case-sensitive and permits static ports', () => {
  const config: ServerConfig = {
    type: 'sse',
    url: 'https://{{url.region}}.{{url.Region}}:8443/mcp',
    credentialTemplate: [
      { target: 'url', name: 'region', allowed: ['us'] },
      { target: 'url', name: 'Region', allowed: ['eu'] },
    ],
  };
  expect(validateCredentialTemplate(config)).toEqual(config.credentialTemplate);
  expect(() =>
    validateCredentialTemplate({ ...config, oauth: { identityMode: 'personal' } }),
  ).toThrow('OAuth');
  expect(() => validateCredentialTemplate({ ...config, type: 'openapi' })).toThrow();
});

test('rejects long malformed URL templates without ambiguous component matching', () => {
  expect(() =>
    validateCredentialTemplate({
      type: 'sse',
      url: 'http://' + '"'.repeat(20_000) + '?\n',
      credentialTemplate: [{ target: 'url', name: 'region', allowed: ['us'] }],
    }),
  ).toThrow('Invalid URL credential template');
});

test.each([
  'https://{{url.region}}.example.com',
  'https://{{url.region}}.example.com?key=value#fragment',
  'https://example.com/{{url.region}}/mcp?key=value#fragment',
])('preserves URL component boundaries: %s', (url) => {
  const config: ServerConfig = {
    type: 'sse',
    url,
    credentialTemplate: [{ target: 'url', name: 'region', allowed: ['us'] }],
  };
  expect(validateCredentialTemplate(config)).toEqual(config.credentialTemplate);
});

test.each(['explicit', 'auto-detected'])(
  'requires a configured key before saving credentials in %s database mode',
  async (mode) => {
    if (mode === 'explicit') process.env.USE_DB = 'true';
    else {
      delete process.env.USE_DB;
      process.env.DB_URL = 'postgres://localhost/mcphub';
    }
    delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    await expect(
      saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' }),
    ).rejects.toThrow('MCPHUB_CREDENTIAL_ENCRYPTION_KEY');
    expect(fs.readdirSync(directory)).toEqual([]);
    expect(await new CredentialBindingDaoImpl().get('shared', 'alice')).toBeNull();
  },
);

test.each(['environment', 'existing file'])(
  'supports the %s key in database mode',
  async (source) => {
    process.env.USE_DB = 'true';
    if (source === 'existing file') {
      fs.writeFileSync(
        `${process.env.MCPHUB_SETTING_PATH}.credentials.key`,
        process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY!,
        { mode: 0o600 },
      );
      delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    }
    await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' });
    expect(
      (await resolveCredentialBinding('shared', 'alice', stdio)).config.env?.PERSONAL_KEY,
    ).toBe('secret');
    expect(fs.existsSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.key`)).toBe(
      source === 'existing file',
    );
  },
);

test('allows local key generation when USE_DB explicitly disables DB_URL auto-detection', async () => {
  process.env.DB_URL = 'postgres://localhost/mcphub';
  delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'secret' });
  expect(fs.existsSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.key`)).toBe(true);
});

describe('copying personal credentials', () => {
  test('re-encrypts for the destination, invalidates its runtime, and remains independent', async () => {
    await saveCredentialBinding('source', 'alice', stdio, {
      'env.PERSONAL_KEY': 'original-secret',
    });
    const invalidate = jest.fn();
    credentialBindingEvents.on('invalidate', invalidate);
    try {
      await copyPersonalCredentialBinding('source', 'target', 'alice', stdio, stdio);
      const dao = new CredentialBindingDaoImpl();
      const source = (await dao.get('source', 'alice'))!;
      const target = (await dao.get('target', 'alice'))!;
      expect(target.encryptedValues).not.toBe(source.encryptedValues);
      expect(await decryptCredentialValues(target)).toEqual({
        'env.PERSONAL_KEY': 'original-secret',
      });
      expect(invalidate).toHaveBeenCalledWith({ serverName: 'target', username: 'alice' });
      await deleteCredentialBindings({ serverName: 'source', username: 'alice' });
      expect(
        (await resolveCredentialBinding('target', 'alice', stdio)).config.env?.PERSONAL_KEY,
      ).toBe('original-secret');
      expect(await dao.get('target', 'bob')).toBeNull();
    } finally {
      credentialBindingEvents.off('invalidate', invalidate);
    }
  });

  test('requires explicit overwrite and preserves the target on decryption failure', async () => {
    await saveCredentialBinding('source', 'alice', stdio, { 'env.PERSONAL_KEY': 'new-secret' });
    await saveCredentialBinding('target', 'alice', stdio, { 'env.PERSONAL_KEY': 'old-secret' });
    await expect(
      copyPersonalCredentialBinding('source', 'target', 'alice', stdio, stdio),
    ).rejects.toThrow('Confirm overwriting');
    await copyPersonalCredentialBinding('source', 'target', 'alice', stdio, stdio, true);
    const dao = new CredentialBindingDaoImpl();
    const target = await dao.get('target', 'alice');
    await dao.save({ ...(await dao.get('source', 'alice'))!, encryptedValues: 'damaged' });
    await expect(
      copyPersonalCredentialBinding('source', 'target', 'alice', stdio, stdio, true),
    ).rejects.toThrow('Unable to unlock');
    expect(await dao.get('target', 'alice')).toEqual(target);
  });

  test('matches headers case-insensitively and drops extra source slots', async () => {
    const source: ServerConfig = {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      credentialTemplate: [
        { target: 'headers', name: 'X-API-Key' },
        { target: 'headers', name: 'X-Extra' },
      ],
    };
    const target: ServerConfig = {
      ...source,
      credentialTemplate: [{ target: 'headers', name: 'x-api-key' }],
    };
    await saveCredentialBinding('source', 'alice', source, {
      'headers.X-API-Key': 'secret',
      'headers.X-Extra': 'extra',
    });
    await copyPersonalCredentialBinding('source', 'target', 'alice', source, target);
    expect(
      await decryptCredentialValues((await new CredentialBindingDaoImpl().get('target', 'alice'))!),
    ).toEqual({ 'headers.x-api-key': 'secret' });
  });

  test('rejects missing sources, same-server copies, incompatible slots and disallowed URL values', async () => {
    await expect(
      copyPersonalCredentialBinding('source', 'target', 'alice', stdio, stdio),
    ).rejects.toThrow('not configured');
    await expect(
      copyPersonalCredentialBinding('source', 'source', 'alice', stdio, stdio),
    ).rejects.toThrow('different source');
    const other: ServerConfig = {
      ...stdio,
      credentialTemplate: [{ target: 'env', name: 'OTHER_KEY' }],
    };
    await expect(
      copyPersonalCredentialBinding('source', 'target', 'alice', stdio, other),
    ).rejects.toThrow('incompatible');
    const regional: ServerConfig = {
      type: 'streamable-http',
      url: 'https://example.com/{{url.region}}',
      credentialTemplate: [{ target: 'url', name: 'region', allowed: ['us', 'eu'] }],
    };
    await saveCredentialBinding('source', 'alice', regional, { 'url.region': 'eu' });
    const target = {
      ...regional,
      credentialTemplate: [{ target: 'url' as const, name: 'region', allowed: ['us'] }],
    };
    await expect(
      copyPersonalCredentialBinding('source', 'target', 'alice', regional, target),
    ).rejects.toThrow('URL');
    expect(await new CredentialBindingDaoImpl().get('target', 'alice')).toBeNull();
  });

  test('does not overwrite a target changed while copying', async () => {
    await saveCredentialBinding('source', 'alice', stdio, { 'env.PERSONAL_KEY': 'source-secret' });
    const compare = jest
      .spyOn(CredentialBindingDaoImpl.prototype, 'compareAndSave')
      .mockResolvedValueOnce(false);
    try {
      await expect(
        copyPersonalCredentialBinding('source', 'target', 'alice', stdio, stdio),
      ).rejects.toThrow('Target credentials changed');
      expect(await new CredentialBindingDaoImpl().get('target', 'alice')).toBeNull();
    } finally {
      compare.mockRestore();
    }
  });
});

test('suspends file bindings during a destination change and restores the original ciphertext', async () => {
  const dao = new CredentialBindingDaoImpl();
  await saveCredentialBinding('shared', 'alice', stdio, { 'env.PERSONAL_KEY': 'value' });
  const original = await dao.get('shared', 'alice');
  const restore = dao.suspendForUpdate('shared');
  await expect(resolveCredentialBinding('shared', 'alice', stdio)).rejects.toThrow();
  await saveCredentialBinding('other', 'bob', stdio, { 'env.PERSONAL_KEY': 'other' });
  restore();
  expect(await dao.get('shared', 'alice')).toEqual(original);
  expect(await dao.get('other', 'bob')).not.toBeNull();
});
