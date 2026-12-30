import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { JWT_SECRET } from '../config/jwt.js';
import { safeCompare } from './safeCompare.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_DEFAULT_WINDOW = 1;
export const TOTP_ISSUER = 'MCPHub';
export const RECOVERY_CODE_COUNT = 10;

const TOTP_ENVELOPE_PREFIX = 'totp:v1:';
const TOTP_HKDF_INFO = Buffer.from('mcphub:totp-secret:v1', 'utf8');
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const normalized = input.replace(/[\s=-]+/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new Error('Invalid base32 TOTP secret');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(byteLength = 20): string {
  return base32Encode(randomBytes(byteLength));
}

export function buildTotpUri(params: {
  secret: string;
  username: string;
  issuer?: string;
}): string {
  const issuer = params.issuer ?? TOTP_ISSUER;
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(params.username)}`;
  const query = new URLSearchParams({
    secret: params.secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

export function generateTotpCodeForStep(secret: string, step: number): string {
  const key = base32Decode(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const otp = binary % 10 ** TOTP_DIGITS;
  return String(otp).padStart(TOTP_DIGITS, '0');
}

export function generateTotpCode(secret: string, nowMs = Date.now()): string {
  const step = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
  return generateTotpCodeForStep(secret, step);
}

export function verifyTotpCode(
  secret: string,
  code: unknown,
  options: { nowMs?: number; window?: number } = {},
): { valid: true; timeStep: number } | { valid: false } {
  if (typeof code !== 'string') {
    return { valid: false };
  }
  const normalized = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) {
    return { valid: false };
  }
  const nowMs = options.nowMs ?? Date.now();
  const window = options.window ?? TOTP_DEFAULT_WINDOW;
  const currentStep = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);

  let matchedStep: number | null = null;
  for (let offset = -window; offset <= window; offset += 1) {
    const candidateStep = currentStep + offset;
    if (candidateStep < 0) continue;
    const expected = generateTotpCodeForStep(secret, candidateStep);
    if (safeCompare(normalized, expected)) {
      matchedStep = candidateStep;
    }
  }

  return matchedStep !== null ? { valid: true, timeStep: matchedStep } : { valid: false };
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = randomBytes(8);
    let raw = '';
    for (let j = 0; j < 8; j += 1) {
      raw += RECOVERY_ALPHABET[bytes[j] % RECOVERY_ALPHABET.length];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(code: string): string {
  return code.replace(/[\s-]+/g, '').toUpperCase();
}

export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');
}

const getCredentialKey = (): { source: 'key' | 'jwt'; key: Buffer } => {
  const configured = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  if (configured && configured.trim() !== '') {
    const master = Buffer.from(configured, 'base64');
    if (master.length !== 32 || master.toString('base64') !== configured) {
      throw new Error(
        'Invalid MCPHUB_CREDENTIAL_ENCRYPTION_KEY: expected 32 random bytes, base64 encoded',
      );
    }
    return {
      source: 'key',
      key: Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), TOTP_HKDF_INFO, 32)),
    };
  }
  return {
    source: 'jwt',
    key: Buffer.from(
      hkdfSync('sha256', Buffer.from(JWT_SECRET, 'utf8'), Buffer.alloc(0), TOTP_HKDF_INFO, 32),
    ),
  };
};

const getKeyForSource = (source: 'key' | 'jwt'): Buffer => {
  if (source === 'key') {
    const configured = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    if (!configured || configured.trim() === '') {
      throw new Error('MCPHUB_CREDENTIAL_ENCRYPTION_KEY is required to decrypt TOTP secret');
    }
    const master = Buffer.from(configured, 'base64');
    if (master.length !== 32 || master.toString('base64') !== configured) {
      throw new Error('Invalid MCPHUB_CREDENTIAL_ENCRYPTION_KEY');
    }
    return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), TOTP_HKDF_INFO, 32));
  }
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(JWT_SECRET, 'utf8'), Buffer.alloc(0), TOTP_HKDF_INFO, 32),
  );
};

const buildAad = (username: string): Buffer =>
  Buffer.from(JSON.stringify(['user-totp', username]), 'utf8');

export function encryptTotpSecret(username: string, secret: string): string {
  const { source, key } = getCredentialKey();
  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildAad(username));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${TOTP_ENVELOPE_PREFIX}${source}:${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
}

export function decryptTotpSecret(username: string, stored: string): string {
  if (!stored.startsWith(TOTP_ENVELOPE_PREFIX)) {
    throw new Error('Invalid TOTP secret envelope');
  }
  const parts = stored.slice(TOTP_ENVELOPE_PREFIX.length).split(':');
  if (parts.length !== 4) {
    throw new Error('Malformed TOTP secret envelope');
  }
  const [source, ivB64, tagB64, ctB64] = parts;
  if (source !== 'key' && source !== 'jwt') {
    throw new Error('Unsupported TOTP secret key source');
  }
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(ctB64, 'base64');
  if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw new Error('Invalid TOTP secret envelope parameters');
  }
  const key = getKeyForSource(source);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(buildAad(username));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
