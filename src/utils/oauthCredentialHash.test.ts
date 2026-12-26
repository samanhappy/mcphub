import {
  hashOAuthCredential,
  isConfidentialOAuthClient,
  oauthAccessTokenMatches,
  oauthClientSecretMatches,
  oauthRefreshTokenMatches,
  shouldStoreHashedOAuthCredentials,
} from './oauthCredentialHash.js';

describe('oauthCredentialHash', () => {
  it('hashes credentials with SHA-256 hex digest', () => {
    const hash = hashOAuthCredential('secret-value');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(hashOAuthCredential('secret-value'));
    expect(hash).not.toBe(hashOAuthCredential('other-value'));
  });

  it('identifies confidential clients across hashed, legacy plaintext, and flag forms', () => {
    expect(isConfidentialOAuthClient({})).toBe(false);
    expect(isConfidentialOAuthClient({ clientSecret: 'legacy' })).toBe(true);
    expect(isConfidentialOAuthClient({ clientSecretHash: hashOAuthCredential('s') })).toBe(true);
    expect(isConfidentialOAuthClient({ isConfidential: true })).toBe(true);
  });

  it('matches client secrets against hashed and legacy plaintext records', () => {
    const hashedClient = { clientSecretHash: hashOAuthCredential('top-secret') };
    expect(oauthClientSecretMatches(hashedClient, 'top-secret')).toBe(true);
    expect(oauthClientSecretMatches(hashedClient, 'wrong-secret')).toBe(false);
    expect(oauthClientSecretMatches(hashedClient, '')).toBe(false);

    const legacyClient = { clientSecret: 'legacy-secret' };
    expect(oauthClientSecretMatches(legacyClient, 'legacy-secret')).toBe(true);
    expect(oauthClientSecretMatches(legacyClient, 'wrong')).toBe(false);

    // Rotated by an older version after hashing: only the newer raw secret is valid
    const rotatedDuringRollback = { ...hashedClient, clientSecret: 'rotated' };
    expect(oauthClientSecretMatches(rotatedDuringRollback, 'rotated')).toBe(true);
    expect(oauthClientSecretMatches(rotatedDuringRollback, 'top-secret')).toBe(false);
  });

  it('matches access and refresh tokens against hashed and legacy plaintext records', () => {
    const hashedToken = {
      accessTokenHash: hashOAuthCredential('access-1'),
      refreshTokenHash: hashOAuthCredential('refresh-1'),
    };
    expect(oauthAccessTokenMatches(hashedToken, 'access-1')).toBe(true);
    expect(oauthAccessTokenMatches(hashedToken, 'access-2')).toBe(false);
    expect(oauthRefreshTokenMatches(hashedToken, 'refresh-1')).toBe(true);
    expect(oauthRefreshTokenMatches(hashedToken, 'refresh-2')).toBe(false);

    const legacyToken = {
      accessToken: 'legacy-access',
      refreshToken: 'legacy-refresh',
    };
    expect(oauthAccessTokenMatches(legacyToken, 'legacy-access')).toBe(true);
    expect(oauthRefreshTokenMatches(legacyToken, 'legacy-refresh')).toBe(true);
  });

  it('keeps the legacy format on replica or managed-schema deployments unless opted in', () => {
    expect(shouldStoreHashedOAuthCredentials({})).toBe(true);
    expect(shouldStoreHashedOAuthCredentials({ MCPHUB_REPLICA_MODE: 'true' })).toBe(false);
    expect(shouldStoreHashedOAuthCredentials({ DB_SYNCHRONIZE: 'false' })).toBe(false);
    expect(
      shouldStoreHashedOAuthCredentials({
        MCPHUB_REPLICA_MODE: 'true',
        DB_SYNCHRONIZE: 'false',
        MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS: 'true',
      }),
    ).toBe(true);
    expect(
      shouldStoreHashedOAuthCredentials({ MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS: 'false' }),
    ).toBe(false);
  });
});
