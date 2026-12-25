import type { ServerConfig } from '../types/index.js';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export const SERVER_SECRET_ENVELOPE_PREFIX = 'enc:v1:';
const SERVER_SECRET_HKDF_INFO = Buffer.from('mcphub:server-config-secrets:v1', 'utf8');
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

export type ServerSecretField = 'env' | 'headers' | 'oauth';

export class ServerSecretEncryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServerSecretEncryptionError';
  }
}

let cachedMasterRaw: string | undefined;
let cachedDerivedKey: Buffer | null = null;

const parseMasterKey = (encoded: string): Buffer => {
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new ServerSecretEncryptionError(
      'Invalid encryption key: MCPHUB_CREDENTIAL_ENCRYPTION_KEY must contain 32 random bytes, base64 encoded',
    );
  }
  return key;
};

/**
 * Returns the HKDF-derived 32-byte key for server config secrets when
 * `MCPHUB_CREDENTIAL_ENCRYPTION_KEY` is configured, or `null` when encryption
 * at rest is not enabled. Throws `ServerSecretEncryptionError` if the env var
 * is set but malformed.
 */
export const getServerSecretEncryptionKey = (): Buffer | null => {
  const configured = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  if (configured === undefined || configured === '') {
    cachedMasterRaw = undefined;
    cachedDerivedKey = null;
    return null;
  }
  if (cachedMasterRaw === configured && cachedDerivedKey) {
    return cachedDerivedKey;
  }
  const masterKey = parseMasterKey(configured);
  const derived = Buffer.from(
    hkdfSync('sha256', masterKey, Buffer.alloc(0), SERVER_SECRET_HKDF_INFO, 32),
  );
  cachedMasterRaw = configured;
  cachedDerivedKey = derived;
  return derived;
};

export const isEncryptedServerSecret = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith(SERVER_SECRET_ENVELOPE_PREFIX);

const buildAad = (field: ServerSecretField, keyName: string): Buffer =>
  Buffer.from(JSON.stringify(['server-config', field, keyName]), 'utf8');

/**
 * Encrypts a single server config secret value using AES-256-GCM with AAD
 * bound to `(field, keyName)`. Returns the plaintext unchanged when no
 * encryption key is configured.
 */
export const encryptServerSecretValue = (
  field: ServerSecretField,
  keyName: string,
  value: string,
): string => {
  const key = getServerSecretEncryptionKey();
  if (!key) {
    return value;
  }
  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildAad(field, keyName));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${SERVER_SECRET_ENVELOPE_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
};

/**
 * Decrypts a single server config secret value. Plaintext values without the
 * `enc:v1:` prefix pass through unchanged for backward compatibility. Encrypted
 * values fail closed with `ServerSecretEncryptionError` if the key is missing,
 * invalid, or authentication fails.
 */
export const decryptServerSecretValue = (
  field: ServerSecretField,
  keyName: string,
  value: string,
): string => {
  if (!isEncryptedServerSecret(value)) {
    return value;
  }
  const key = getServerSecretEncryptionKey();
  if (!key) {
    throw new ServerSecretEncryptionError(
      `Encrypted server ${field} value for "${keyName}" cannot be decrypted because MCPHUB_CREDENTIAL_ENCRYPTION_KEY is not configured`,
    );
  }
  const body = value.slice(SERVER_SECRET_ENVELOPE_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) {
    throw new ServerSecretEncryptionError(
      `Unable to decrypt server ${field} value for "${keyName}": malformed ciphertext envelope`,
    );
  }
  const [ivB64, tagB64, ctB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(ctB64, 'base64');
  if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw new ServerSecretEncryptionError(
      `Unable to decrypt server ${field} value for "${keyName}": invalid IV or auth tag length`,
    );
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(buildAad(field, keyName));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new ServerSecretEncryptionError(
      `Unable to decrypt server ${field} value for "${keyName}": authentication failed; verify MCPHUB_CREDENTIAL_ENCRYPTION_KEY`,
    );
  }
};

export const encryptServerSecretRecord = (
  field: ServerSecretField,
  record?: Record<string, string> | null,
): Record<string, string> | undefined => {
  if (!record || typeof record !== 'object') {
    return record ?? undefined;
  }
  const key = getServerSecretEncryptionKey();
  if (!key) {
    return { ...record };
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    result[k] = typeof v === 'string' ? encryptServerSecretValue(field, k, v) : v;
  }
  return result;
};

export const decryptServerSecretRecord = (
  field: ServerSecretField,
  record?: Record<string, string> | null,
): Record<string, string> | undefined => {
  if (!record || typeof record !== 'object') {
    return record ?? undefined;
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    result[k] = typeof v === 'string' ? decryptServerSecretValue(field, k, v) : v;
  }
  return result;
};

type ServerOAuth = ServerConfig['oauth'];

export function mapOAuthSecrets(
  oauth: ServerOAuth,
  transform: typeof encryptServerSecretValue,
): ServerOAuth {
  if (!oauth) return oauth;
  const result = { ...oauth };
  for (const key of ['accessToken', 'refreshToken', 'clientSecret'] as const) {
    const value = oauth[key];
    if (typeof value === 'string') result[key] = transform('oauth', key, value);
  }
  const pending = oauth.pendingAuthorization;
  if (typeof pending?.codeVerifier === 'string') {
    result.pendingAuthorization = {
      ...pending,
      codeVerifier: transform('oauth', 'pendingAuthorization.codeVerifier', pending.codeVerifier),
    };
  }
  const registration = oauth.dynamicRegistration;
  if (typeof registration?.initialAccessToken === 'string') {
    result.dynamicRegistration = {
      ...registration,
      initialAccessToken: transform(
        'oauth',
        'dynamicRegistration.initialAccessToken',
        registration.initialAccessToken,
      ),
    };
  }
  return result;
}

export const encryptServerOAuth = (oauth: ServerOAuth) =>
  mapOAuthSecrets(oauth, encryptServerSecretValue);
export const decryptServerOAuth = (oauth: ServerOAuth) =>
  mapOAuthSecrets(oauth, decryptServerSecretValue);

export function hasPlaintextOAuthSecrets(oauth: ServerOAuth): boolean {
  let found = false;
  mapOAuthSecrets(oauth, (_field, _path, value) => {
    found ||= !isEncryptedServerSecret(value);
    return value;
  });
  return found;
}
