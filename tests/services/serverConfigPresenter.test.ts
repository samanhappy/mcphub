import {
  presentServerForPrincipal,
  presentServerInfoForPrincipal,
} from '../../src/services/serverConfigPresenter.js';
import { UserContextService } from '../../src/services/userContextService.js';

jest.mock('../../src/services/userContextService.js', () => ({
  UserContextService: {
    getInstance: jest.fn(() => ({
      getCurrentUser: mockGetCurrentUser,
    })),
  },
}));

const mockGetCurrentUser = jest.fn();

// Sentinel secrets from the Phase 1 plan. Every safe-view assertion below
// checks the SERIALIZED output so a nested leak cannot slip through.
// `futureSetting` simulates an unrecognized ServerConfig field added in a
// future release — the allowlist must withhold it too.
const SENTINELS = [
  'Bearer mcphub-phase1-secret',
  'mcphub-phase1-api-key',
  'mcphub-phase1-client-secret',
  'mcphub-phase1-refresh-token',
  'mcphub-phase1-proxy-password',
  'mcphub-phase1-future-secret',
];

const admin = { username: 'admin', isAdmin: true };
const bob = { username: 'bob', isAdmin: false };
const alice = { username: 'alice', isAdmin: false };

const buildRawServerConfig = (): Record<string, unknown> => ({
  name: 'org-search',
  type: 'streamable-http',
  url: 'https://mcp.example.com/mcp',
  command: undefined,
  args: ['--token', 'mcphub-phase1-secret'],
  description: 'Org web search',
  env: { UPSTREAM_API_KEY: 'mcphub-phase1-api-key' },
  headers: { Authorization: 'Bearer mcphub-phase1-secret' },
  passthroughHeaders: ['X-Request-Id'],
  owner: 'bob',
  visibility: 'public',
  sharedWithUsers: ['alice'],
  enabled: true,
  options: { timeout: 30000 },
  oauth: {
    clientId: 'client-123',
    clientSecret: 'mcphub-phase1-client-secret',
    accessToken: 'at-secret',
    refreshToken: 'mcphub-phase1-refresh-token',
    pendingAuthorization: { state: 'oauth-state-value', codeVerifier: 'pkce-secret' },
  },
  proxy: { server: 'proxy.example.com', password: 'mcphub-phase1-proxy-password' },
  openapi: {
    url: 'https://api.example.com/openapi.json',
    version: '3.1.0',
    security: {
      type: 'apiKey',
      apiKey: { name: 'X-Key', in: 'header', value: 'mcphub-phase1-api-key' },
    },
  },
  perSessionClient: false,
  startOnDemand: false,
  idleTimeoutMs: 300000,
  enableKeepAlive: true,
  keepAliveInterval: 60000,
  tools: { search: { enabled: true } },
  // Unrecognized field a future MCPHub version might add. The restricted view
  // is allowlist-based, so this must never leak to shared users.
  futureSetting: 'mcphub-phase1-future-secret',
});

describe('serverConfigPresenter (#1036 Phase 1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentUser.mockReturnValue(null);
  });

  describe('presentServerForPrincipal', () => {
    it('returns only opted-in values to config readers without mutating the input', () => {
      const raw = {
        ...buildRawServerConfig(),
        headers: { Authorization: SENTINELS[0], Accept: 'application/json' },
        visibleValues: { headers: ['Accept'] },
      };
      const snapshot = JSON.stringify(raw);

      const presented = presentServerForPrincipal(raw, bob);

      expect(presented.view).toBe('full');
      expect(presented.data).toMatchObject({
        env: {},
        headers: { Accept: 'application/json' },
        hiddenValues: { env: ['UPSTREAM_API_KEY'], headers: ['Authorization'] },
      });
      expect(presentServerForPrincipal(raw, admin).data).toEqual(presented.data);
      expect(JSON.stringify(raw)).toBe(snapshot);
      // Deep copy: mutating the presented data must not touch the source
      (presented.data as Record<string, unknown>).description = 'tampered';
      expect((raw as Record<string, unknown>).description).toBe('Org web search');
    });

    it('gives shared users an allowlisted view with no connection configuration', () => {
      const raw = buildRawServerConfig();

      const presented = presentServerForPrincipal(raw, alice);

      expect(presented.view).toBe('safe');
      const data = presented.data as Record<string, unknown>;
      expect(data).toEqual({
        name: 'org-search',
        description: 'Org web search',
        type: 'streamable-http',
        visibility: 'public',
        owner: 'bob',
        enabled: true,
        tools: { search: { enabled: true } },
        configRestricted: true,
      });
    });

    it('keeps server tags in the shared-user view', () => {
      const raw = { ...buildRawServerConfig(), tags: ['search', 'prod'] };

      const presented = presentServerForPrincipal(raw, alice);

      expect((presented.data as Record<string, unknown>).tags).toEqual(['search', 'prod']);
    });

    it('keeps repository and documentation links in the shared-user view (#1495)', () => {
      const raw = {
        ...buildRawServerConfig(),
        repositoryUrl: 'https://github.com/owner/repo',
        documentationUrl: 'https://docs.example.com',
      };

      const presented = presentServerForPrincipal(raw, alice);

      const data = presented.data as Record<string, unknown>;
      expect(data.repositoryUrl).toBe('https://github.com/owner/repo');
      expect(data.documentationUrl).toBe('https://docs.example.com');
    });

    it('withholds url, command and every other raw config field from shared users', () => {
      const body = JSON.stringify(presentServerForPrincipal(buildRawServerConfig(), alice));
      for (const withheld of [
        'https://mcp.example.com/mcp',
        '"command"',
        '"args"',
        '"env"',
        '"headers"',
        '"oauth"',
        '"proxy"',
        '"openapi"',
        '"options"',
        '"passthroughHeaders"',
        '"sharedWithUsers"',
        '"perSessionClient"',
        '"startOnDemand"',
        '"idleTimeoutMs"',
        '"enableKeepAlive"',
        '"keepAliveInterval"',
        '"futureSetting"',
      ]) {
        expect(body).not.toContain(withheld);
      }
    });

    it('serializes the safe view without any sentinel secret, including unknown fields', () => {
      const body = JSON.stringify(presentServerForPrincipal(buildRawServerConfig(), alice));
      for (const sentinel of SENTINELS) {
        expect(body).not.toContain(sentinel);
      }
      expect(body).not.toContain('at-secret');
      expect(body).not.toContain('oauth-state-value');
      expect(body).not.toContain('pkce-secret');
    });

    it('an explicitly null principal stays anonymous even when the ambient context is admin', () => {
      mockGetCurrentUser.mockReturnValue(admin);

      const presented = presentServerForPrincipal(buildRawServerConfig(), null);

      expect(presented.view).toBe('safe');
      const body = JSON.stringify(presented.data);
      for (const sentinel of SENTINELS) {
        expect(body).not.toContain(sentinel);
      }
    });

    it('falls back to the ambient user context when no principal is passed', () => {
      mockGetCurrentUser.mockReturnValue(admin);
      const presented = presentServerForPrincipal({ owner: 'bob', visibility: 'private' });
      expect(presented.view).toBe('full');

      mockGetCurrentUser.mockReturnValue(alice);
      const restricted = presentServerForPrincipal({ owner: 'bob', visibility: 'private' });
      expect(restricted.view).toBe('safe');
    });
  });

  describe('presentServerInfoForPrincipal', () => {
    const info = {
      name: 'org-search',
      owner: 'bob',
      status: 'connected',
      tools: [{ name: 'search' }],
      createTime: 1234567890,
      oauth: {
        authorizationUrl: 'https://auth.example.com/authorize?state=oauth-state-value',
        state: 'oauth-state-value',
        clientIdConfigured: true,
        connected: false,
      },
      config: {
        type: 'streamable-http',
        description: 'Org web search',
        command: 'npx',
      },
    };

    it('leaves entries intact for config readers', () => {
      expect(presentServerInfoForPrincipal(info, bob)).toBe(info);
      expect(presentServerInfoForPrincipal(info, admin)).toBe(info);
    });

    it('strips OAuth session fields but keeps indicators for other users', () => {
      const presented = presentServerInfoForPrincipal(info, alice) as Record<string, unknown>;
      const oauth = presented.oauth as Record<string, unknown>;
      expect(oauth.authorizationUrl).toBeUndefined();
      expect(oauth.state).toBeUndefined();
      expect(oauth.clientIdConfigured).toBe(true);
      expect(oauth.connected).toBe(false);
      expect(presented.status).toBe('connected');
    });

    it('reduces the embedded connection config to the safe allowlist', () => {
      const presented = presentServerInfoForPrincipal(info, alice) as Record<string, unknown>;
      const config = presented.config as Record<string, unknown>;
      expect(config.type).toBe('streamable-http');
      expect(config.description).toBe('Org web search');
      expect(config.command).toBeUndefined();
      expect(config.configRestricted).toBe(true);
    });

    it('never leaks the OAuth state or command values in serialized output', () => {
      const body = JSON.stringify([presentServerInfoForPrincipal(info, alice)]);
      expect(body).not.toContain('oauth-state-value');
      expect(body).not.toContain('"command"');
    });

    describe.each([
      {
        label: 'credential-bearing URL',
        rawError: 'Failed to connect to https://mcp.example.com/mcp?token=mcphub-runtime-secret',
      },
      {
        label: 'bearer token header',
        rawError: 'Authorization: Bearer mcphub-runtime-bearer rejected by upstream',
      },
      {
        label: 'arbitrary secret no sanitizer would necessarily match',
        rawError: 'connection failed for mcphub-arbitrary-runtime-secret',
      },
    ])('runtime error redaction ($label)', ({ rawError }) => {
      const errored = { ...info, status: 'disconnected', error: rawError };

      it('replaces the raw error with a generic message for restricted users', () => {
        const presented = presentServerInfoForPrincipal(errored, alice) as Record<
          string,
          unknown
        >;
        // The raw upstream text must not survive heuristic redaction — only
        // the generic placeholder may appear.
        expect(presented.error).toBe('Server connection failed');
        // Runtime metadata stays so shared users can see connection state.
        expect(presented.status).toBe('disconnected');
      });

      it('never leaks the raw error in serialized output', () => {
        const body = JSON.stringify(presentServerInfoForPrincipal(errored, alice));
        for (const sentinel of [
          'mcphub-runtime-secret',
          'mcphub-runtime-bearer',
          'mcphub-arbitrary-runtime-secret',
          rawError,
        ]) {
          expect(body).not.toContain(sentinel);
        }
        expect(body).toContain('Server connection failed');
      });

      it('keeps the original error for owner and admin', () => {
        for (const principal of [bob, admin]) {
          const presented = presentServerInfoForPrincipal(errored, principal) as Record<
            string,
            unknown
          >;
          expect(presented.error).toBe(rawError);
        }
      });

      it('preserves a null error state as null', () => {
        const clean = { ...info, error: null };
        const presented = presentServerInfoForPrincipal(clean, alice) as Record<string, unknown>;
        expect(presented.error).toBeNull();
      });
    });
  });
});
