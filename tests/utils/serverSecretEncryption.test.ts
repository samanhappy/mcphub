import { randomBytes } from 'node:crypto';
import {
  decryptServerSecretRecord,
  decryptServerSecretValue,
  encryptServerSecretRecord,
  encryptServerSecretValue,
  isEncryptedServerSecret,
  SERVER_SECRET_ENVELOPE_PREFIX,
  ServerSecretEncryptionError,
} from '../../src/utils/serverSecretEncryption.js';
import { ServerDaoDbImpl } from '../../src/dao/ServerDaoDbImpl.js';

const makeKey = () => randomBytes(32).toString('base64');

describe('serverSecretEncryption (AES-256-GCM at rest)', () => {
  const originalKey = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    } else {
      process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = originalKey;
    }
  });

  it('passes plaintext through unchanged when MCPHUB_CREDENTIAL_ENCRYPTION_KEY is not set', () => {
    delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    expect(encryptServerSecretValue('env', 'API_KEY', 'secret-123')).toBe('secret-123');
    expect(decryptServerSecretValue('env', 'API_KEY', 'secret-123')).toBe('secret-123');
    expect(encryptServerSecretRecord('headers', { Authorization: 'Bearer tok' })).toEqual({
      Authorization: 'Bearer tok',
    });
  });

  it('encrypts with random IVs and decrypts round-trip when key is configured', () => {
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = makeKey();
    const ct1 = encryptServerSecretValue('env', 'API_KEY', 'secret-123');
    const ct2 = encryptServerSecretValue('env', 'API_KEY', 'secret-123');

    expect(isEncryptedServerSecret(ct1)).toBe(true);
    expect(ct1.startsWith(SERVER_SECRET_ENVELOPE_PREFIX)).toBe(true);
    expect(ct1).not.toBe(ct2);
    expect(ct1).not.toContain('secret-123');
    expect(decryptServerSecretValue('env', 'API_KEY', ct1)).toBe('secret-123');
    expect(decryptServerSecretValue('env', 'API_KEY', ct2)).toBe('secret-123');
  });

  it('binds AAD to (field, keyName) so ciphertexts cannot be transplanted across fields or keys', () => {
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = makeKey();
    const ct = encryptServerSecretValue('env', 'API_KEY', 'secret-123');

    expect(() => decryptServerSecretValue('headers', 'API_KEY', ct)).toThrow(
      ServerSecretEncryptionError,
    );
    expect(() => decryptServerSecretValue('env', 'OTHER_KEY', ct)).toThrow(
      ServerSecretEncryptionError,
    );
  });

  it('fails closed on missing key, wrong key, malformed key, or tampered ciphertext', () => {
    const key1 = makeKey();
    const key2 = makeKey();
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = key1;
    const ct = encryptServerSecretValue('headers', 'X-Api-Key', 'top-secret');

    // Missing key
    delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    expect(() => decryptServerSecretValue('headers', 'X-Api-Key', ct)).toThrow(
      ServerSecretEncryptionError,
    );

    // Wrong key
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = key2;
    expect(() => decryptServerSecretValue('headers', 'X-Api-Key', ct)).toThrow(
      ServerSecretEncryptionError,
    );

    // Tampered ciphertext
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = key1;
    const tampered = `${ct.slice(0, -2)}AA`;
    expect(() => decryptServerSecretValue('headers', 'X-Api-Key', tampered)).toThrow(
      ServerSecretEncryptionError,
    );

    // Malformed key
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = 'not-a-valid-32-byte-base64-key';
    expect(() => encryptServerSecretValue('env', 'K', 'v')).toThrow(ServerSecretEncryptionError);
  });

  it('reads legacy plaintext records cleanly even after encryption key is enabled', () => {
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = makeKey();
    expect(decryptServerSecretRecord('env', { OLD_KEY: 'plain-legacy-val' })).toEqual({
      OLD_KEY: 'plain-legacy-val',
    });
  });

  it('encrypts env/headers at rest in ServerDaoDbImpl while preserving plaintext API and settingsSyncHash', async () => {
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = makeKey();
    const storedRows = new Map<string, any>();

    const dao = new ServerDaoDbImpl();
    const fakeRepo = {
      create: jest.fn(async (row: any) => {
        const saved = { id: 'srv-uuid-1', ...structuredClone(row), settingsSyncHash: 'hash-1' };
        storedRows.set(saved.name, saved);
        return structuredClone(saved);
      }),
      findByName: jest.fn(async (name: string) => {
        const row = storedRows.get(name);
        return row ? structuredClone(row) : null;
      }),
      update: jest.fn(async (name: string, patch: any) => {
        const existing = storedRows.get(name);
        if (!existing) return null;
        const next = { ...existing, ...structuredClone(patch) };
        storedRows.set(name, next);
        return structuredClone(next);
      }),
      exists: jest.fn(async (name: string) => storedRows.has(name)),
      rename: jest.fn(async (oldName: string, newName: string) => {
        const existing = storedRows.get(oldName);
        if (!existing) return false;
        storedRows.delete(oldName);
        storedRows.set(newName, { ...existing, name: newName });
        return true;
      }),
    };
    (dao as any).repository = fakeRepo;

    // 1. Create: DB stores ciphertext, DAO returns plaintext
    const created = await dao.create({
      name: 'billing-mcp',
      type: 'streamable-http',
      url: 'https://billing.example.com/mcp',
      oauth: { clientSecret: 'synthetic-secret' },
      env: { STRIPE_KEY: 'sk_test_synthetic' },
      headers: { Authorization: 'Bearer synthetic-tok' },
      enabled: true,
    });
    expect(created.env).toEqual({ STRIPE_KEY: 'sk_test_synthetic' });
    expect(created.headers).toEqual({ Authorization: 'Bearer synthetic-tok' });

    const persistedAfterCreate = storedRows.get('billing-mcp');
    expect(created.oauth?.clientSecret).toBe('synthetic-secret');
    expect(isEncryptedServerSecret(persistedAfterCreate.oauth.clientSecret)).toBe(true);
    expect(isEncryptedServerSecret(persistedAfterCreate.env.STRIPE_KEY)).toBe(true);
    expect(isEncryptedServerSecret(persistedAfterCreate.headers.Authorization)).toBe(true);
    expect(persistedAfterCreate.env.STRIPE_KEY).not.toContain('sk_test_synthetic');

    // 2. Update with identical env must NOT invalidate settingsSyncHash
    await dao.update('billing-mcp', {
      oauth: { clientSecret: 'synthetic-secret' },
      env: { STRIPE_KEY: 'sk_test_synthetic' },
    });
    expect(storedRows.get('billing-mcp').settingsSyncHash).toBe('hash-1');

    // 3. Update with changed env MUST invalidate settingsSyncHash and re-encrypt
    const updated = await dao.update('billing-mcp', {
      env: { STRIPE_KEY: 'sk_test_rotated' },
    });
    expect(updated?.env).toEqual({ STRIPE_KEY: 'sk_test_rotated' });
    expect(storedRows.get('billing-mcp').settingsSyncHash).toBe('invalidated');
    expect(isEncryptedServerSecret(storedRows.get('billing-mcp').env.STRIPE_KEY)).toBe(true);

    // 4. Rename preserves decryptable secrets
    await dao.rename('billing-mcp', 'billing-mcp-v2');
    const renamed = await dao.findById('billing-mcp-v2');
    expect(renamed?.env).toEqual({ STRIPE_KEY: 'sk_test_rotated' });
    expect(renamed?.headers).toEqual({ Authorization: 'Bearer synthetic-tok' });
  });
});
