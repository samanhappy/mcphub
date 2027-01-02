import {
  base32Decode,
  base32Encode,
  buildTotpUri,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpCode,
  generateTotpCodeForStep,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  verifyTotpCode,
} from '../totp.js';

describe('totp utilities', () => {
  // RFC 6238 Appendix B SHA1 test secret: ASCII "12345678901234567890"
  const rfcSecret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));

  it('round-trips base32 encoding and decoding', () => {
    const raw = Buffer.from('12345678901234567890', 'ascii');
    expect(rfcSecret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(rfcSecret)).toEqual(raw);
  });

  it('matches RFC 6238 SHA1 test vectors (last 6 digits)', () => {
    // RFC 6238 Appendix B 8-digit vectors:
    // t=59 -> 94287082, t=1111111109 -> 07081804, t=1234567890 -> 89005924, t=2000000000 -> 69279037
    expect(generateTotpCode(rfcSecret, 59 * 1000)).toBe('287082');
    expect(generateTotpCode(rfcSecret, 1111111109 * 1000)).toBe('081804');
    expect(generateTotpCode(rfcSecret, 1234567890 * 1000)).toBe('005924');
    expect(generateTotpCode(rfcSecret, 2000000000 * 1000)).toBe('279037');
  });

  it('verifies TOTP codes within +/- 1 time step window and rejects out-of-window codes', () => {
    const nowMs = 1_700_000_010_000;
    const step = Math.floor(nowMs / 1000 / 30);
    const current = generateTotpCodeForStep(rfcSecret, step);
    const prev = generateTotpCodeForStep(rfcSecret, step - 1);
    const stale = generateTotpCodeForStep(rfcSecret, step - 3);

    expect(verifyTotpCode(rfcSecret, current, { nowMs })).toEqual({ valid: true, timeStep: step });
    expect(verifyTotpCode(rfcSecret, prev, { nowMs })).toEqual({ valid: true, timeStep: step - 1 });
    expect(verifyTotpCode(rfcSecret, stale, { nowMs })).toEqual({ valid: false });
    expect(verifyTotpCode(rfcSecret, '12345', { nowMs })).toEqual({ valid: false });
    expect(verifyTotpCode(rfcSecret, null, { nowMs })).toEqual({ valid: false });
  });

  it('builds otpauth URIs with issuer and username', () => {
    const secret = generateTotpSecret();
    const uri = buildTotpUri({ secret, username: 'alice@example.com' });
    expect(uri).toContain('otpauth://totp/MCPHub:alice%40example.com');
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain('issuer=MCPHub');
  });

  it('encrypts and decrypts TOTP secrets with username AAD binding', () => {
    const secret = generateTotpSecret();
    const encrypted = encryptTotpSecret('alice', secret);
    expect(encrypted).not.toContain(secret);
    expect(decryptTotpSecret('alice', encrypted)).toBe(secret);
    expect(() => decryptTotpSecret('bob', encrypted)).toThrow();
  });

  it('encrypts with MCPHUB_CREDENTIAL_ENCRYPTION_KEY when configured', () => {
    const prev = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const secret = generateTotpSecret();
      const encrypted = encryptTotpSecret('alice', secret);
      expect(encrypted.startsWith('totp:v1:key:')).toBe(true);
      expect(decryptTotpSecret('alice', encrypted)).toBe(secret);
    } finally {
      if (prev === undefined) delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
      else process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = prev;
    }
  });

  it('generates formatted single-use recovery codes and normalizes hashes', () => {
    const codes = generateRecoveryCodes(10);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(hashRecoveryCode(code)).toBe(
        hashRecoveryCode(normalizeRecoveryCode(code).toLowerCase()),
      );
    }
  });
});
