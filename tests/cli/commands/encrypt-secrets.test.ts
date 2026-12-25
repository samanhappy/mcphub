import { Client } from 'pg';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decryptServerOAuth,
  decryptServerSecretValue,
  encryptServerSecretValue,
} from '../../../src/utils/serverSecretEncryption.js';

const key = Buffer.alloc(32, 3).toString('base64');
const invoke = (args: string[], secret = key, dbUrl = '') =>
  spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/cli/main.ts', 'encrypt-secrets', '--json', ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, MCPHUB_CREDENTIAL_ENCRYPTION_KEY: secret, DB_URL: dbUrl },
    },
  );

describe('encrypt-secrets', () => {
  let file: string;
  const previous = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  beforeEach(() => {
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = key;
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'encrypt-secrets-')), 'settings.json');
  });
  afterEach(() => {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    if (previous === undefined) delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    else process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = previous;
  });

  it('previews without writing, encrypts only plaintext and does nothing on rerun', () => {
    const existing = encryptServerSecretValue('headers', 'Authorization', 'private');
    const oauth = {
      clientId: 'public',
      refreshToken: 'private',
      pendingAuthorization: { codeVerifier: 'private' },
    };
    const original = JSON.stringify({
      groups: [],
      mcpServers: {
        one: { env: { TOKEN: 'private' }, headers: { Authorization: existing }, oauth },
        two: { headers: { extra: 'private' } },
      },
    });
    fs.writeFileSync(file, original);
    const args = ['--file', file];
    const preview = invoke([...args, '--dry-run']);
    expect(preview.status).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ dryRun: true, servers: 2, values: 4 });
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    const applied = invoke(args);
    expect(JSON.parse(applied.stdout)).toMatchObject({ dryRun: false, servers: 2, values: 4 });
    const saved = fs.readFileSync(file, 'utf8');
    expect(saved + applied.stdout + applied.stderr).not.toContain('private');
    const settings = JSON.parse(saved);
    expect(settings.groups).toEqual([]);
    const one = settings.mcpServers.one;
    expect(one.headers.Authorization).toBe(existing);
    expect(decryptServerSecretValue('env', 'TOKEN', one.env.TOKEN)).toBe('private');
    expect(decryptServerOAuth(one.oauth)).toEqual(oauth);
    expect(JSON.parse(invoke(args).stdout)).toMatchObject({ values: 0, servers: 0 });
    expect(fs.readFileSync(file, 'utf8')).toBe(saved);
  });

  it('fails closed without leaking values or changing earlier servers', () => {
    const existing = encryptServerSecretValue('env', 'TOKEN', 'private');
    const original = JSON.stringify({
      mcpServers: {
        a: { env: { PASSWORD: 'private' } },
        b: { env: { TOKEN: existing } },
      },
    });
    fs.writeFileSync(file, original);
    for (const secret of ['', 'invalid', Buffer.alloc(32, 4).toString('base64')]) {
      const result = invoke(['--file', file, '--debug'], secret);
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).not.toContain('private');
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
    }
    fs.writeFileSync(file, original.replace(existing, 'enc:v1:private'));
    const result = invoke(['--file', file, '--dry-run']);
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('private');
  });

  it('rejects ambiguous targets and unknown flags', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({ mcpServers: { one: { env: { PASSWORD: 'private' } } } }),
    );
    for (const option of ['--database', '--dryrun', '--dry-run=false']) {
      expect(invoke(['--file', file, option]).status).toBe(1);
    }
    expect(fs.readFileSync(file, 'utf8')).toContain('private');
  });

  const pgTest = process.env.MCPHUB_TEST_PG_PORT ? it : it.skip;
  pgTest(
    'rolls back earlier PostgreSQL updates on invalid ciphertext and preserves valid envelopes',
    async () => {
      const schema = 'encrypt_test_' + process.pid;
      const url =
        'postgres://mcphub_test:mcphub_test@127.0.0.1:' +
        process.env.MCPHUB_TEST_PG_PORT +
        '/mcphub_test?options=-csearch_path%3D' +
        schema;
      const client = new Client({ connectionString: url });
      await client.connect();
      await client.query('CREATE SCHEMA ' + schema);
      try {
        await client.query(
          'CREATE TABLE servers (id int primary key, env text, headers text, oauth text)',
        );
        const original = JSON.stringify({ refreshToken: 'private' });
        const saved = encryptServerSecretValue('env', 'TOKEN', 'private');
        await client.query('INSERT INTO servers(id,oauth,env) VALUES (1,$1,$2),(2,NULL,$3)', [
          original,
          JSON.stringify({ TOKEN: saved }),
          JSON.stringify({ TOKEN: 'enc:v1:bad' }),
        ]);
        const read = async () => (await client.query('SELECT * FROM servers WHERE id=1')).rows[0];
        const args = ['--database'];
        expect(invoke(args, key, url).status).toBe(1);
        expect((await read()).oauth).toBe(original);
        await client.query('DELETE FROM servers WHERE id=2');
        expect(JSON.parse(invoke([...args, '--dry-run'], key, url).stdout).values).toBe(1);
        expect((await read()).oauth).toBe(original);
        expect(JSON.parse(invoke(args, key, url).stdout).values).toBe(1);
        const result = await read();
        expect(JSON.parse(result.env).TOKEN).toBe(saved);
        expect(JSON.parse(result.oauth).refreshToken).toMatch(/^enc:v1:/);
        expect(JSON.parse(invoke(args, key, url).stdout).values).toBe(0);
        expect(await read()).toEqual(result);
      } finally {
        await client.query('DROP SCHEMA ' + schema + ' CASCADE');
        await client.end();
      }
    },
    30000,
  );
});
