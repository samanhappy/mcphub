import { Request, Response } from 'express';
import { jest } from '@jest/globals';
import {
  createOwnerBoundSessionId,
  handleSseConnection,
  validateBearerAuth,
  handleSseMessage,
  handleMcpPostRequest,
  handleMcpOtherRequest,
  getGroup,
  getConnectionCount,
  transports,
} from './sseService.js';

// Default mock system config
const defaultSystemConfig = {
  routing: {
    enableGlobalRoute: true,
    enableGroupNameRoute: true,
    enableBearerAuth: true,
    bearerAuthKey: 'test-key',
    bearerAuthHeaderName: 'Authorization',
    jsonBodyLimit: '1mb',
    skipAuth: false,
  },
  enableSessionRebuild: false,
};

import { isInitializeRequest } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { SSEServerTransport } from '@modelcontextprotocol/server-legacy/sse';

// Mutable mock config that can be changed in tests
let currentSystemConfig = { ...defaultSystemConfig };

// Mock dependencies
jest.mock('./mcpService.js', () => ({
  deleteMcpServer: jest.fn(),
  getMcpServer: jest.fn(() => ({
    connect: jest.fn(),
  })),
}));

jest.mock('../config/index.js', () => {
  const config = {
    basePath: '/test',
  };
  return {
    __esModule: true,
    default: config,
  };
});

// Mock DAO layer
jest.mock('../dao/index.js', () => ({
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn().mockImplementation(() => Promise.resolve(currentSystemConfig)),
  })),
  getBearerKeyDao: jest.fn(() => ({
    // Keep these unit tests aligned with legacy routing semantics:
    // enableBearerAuth + bearerAuthKey -> one enabled key (token=bearerAuthKey)
    // otherwise -> no enabled keys (bearer auth effectively disabled)
    findEnabled: jest.fn().mockImplementation(async () => {
      const routing = (currentSystemConfig as any)?.routing || {};
      const enabled = !!routing.enableBearerAuth;
      const token = String(routing.bearerAuthKey || '').trim();
      if (!enabled || !token) {
        return [];
      }
      return [
        {
          id: 'test-key-id',
          name: 'default',
          token,
          enabled: true,
          accessType: 'all',
          allowedGroups: [],
          allowedServers: [],
        },
      ];
    }),
  })),
  getGroupDao: jest.fn(() => ({
    findByName: jest.fn().mockResolvedValue(null),
    findById: jest.fn().mockResolvedValue(null),
  })),
  getServerDao: jest.fn(() => ({
    findById: jest.fn().mockResolvedValue(null),
  })),
  getUserDao: jest.fn(() => ({
    findByUsername: jest.fn().mockResolvedValue(null),
  })),
}));

// Mock oauthBearer
jest.mock('../utils/oauthBearer.js', () => ({
  resolveOAuthUserFromToken: jest.fn<() => Promise<unknown>>().mockResolvedValue(undefined),
}));

jest.mock('./userContextService.js', () => ({
  UserContextService: {
    getInstance: jest.fn(() => ({
      getCurrentUser: jest.fn(() => ({ username: 'testuser' })),
      hasUser: jest.fn(() => true),
      setCurrentUser: jest.fn(),
      clearCurrentUser: jest.fn(),
    })),
  },
}));

jest.mock('@modelcontextprotocol/server-legacy/sse', () => ({
  SSEServerTransport: jest.fn().mockImplementation((_path, _res) => ({
    sessionId: 'test-session-id',
    connect: jest.fn(),
    handlePostMessage: jest.fn(),
  })),
}));

jest.mock('@modelcontextprotocol/node', () => ({
  NodeStreamableHTTPServerTransport: jest
    .fn()
    .mockImplementation(() => mockStreamableHTTPServerTransport),
  toWebRequest: jest.fn(async () => ({})),
  toNodeHandler: jest.fn(() => jest.fn()),
}));

jest.mock('@modelcontextprotocol/server', () => ({
  ...jest.requireActual<typeof import('@modelcontextprotocol/server')>(
    '@modelcontextprotocol/server',
  ),
  isInitializeRequest: jest.fn(() => true),
  isLegacyRequest: jest.fn(async () => true),
  createMcpHandler: jest.fn(() => ({
    close: jest.fn().mockResolvedValue(undefined),
  })),
}));

// Import mocked modules
import { getMcpServer } from './mcpService.js';
import { UserContextService } from './userContextService.js';
import { resolveOAuthUserFromToken } from '../utils/oauthBearer.js';
import { getBearerKeyDao, getGroupDao, getServerDao, getUserDao } from '../dao/index.js';

// Helper function to update the mock system config
const setMockSystemConfig = (config: Partial<typeof defaultSystemConfig>) => {
  currentSystemConfig = {
    ...defaultSystemConfig,
    ...config,
    routing: {
      ...defaultSystemConfig.routing,
      ...(config.routing || {}),
    },
  };
};

type MockResponse = Response & {
  status: jest.Mock;
  send: jest.Mock;
  json: jest.Mock;
  end: jest.Mock;
  setHeader: jest.Mock;
  headersStore: Record<string, string>;
};

const EXPECTED_METADATA_URL = 'http://localhost:3000/.well-known/oauth-protected-resource/test/sse';

// Create mock instances for testing
const mockStreamableHTTPServerTransport = {
  sessionId: 'test-session-id',
  connect: jest.fn(),
  handleRequest: jest.fn(),
  onclose: null,
  _webStandardTransport: {
    sessionId: undefined as string | undefined,
    _initialized: false,
  },
};

const resetMockStreamableHTTPServerTransport = () => {
  mockStreamableHTTPServerTransport.sessionId = 'test-session-id';
  mockStreamableHTTPServerTransport.onclose = null;
  mockStreamableHTTPServerTransport._webStandardTransport.sessionId = undefined;
  mockStreamableHTTPServerTransport._webStandardTransport._initialized = false;
};

// Mock Express Request and Response
const createMockRequest = (overrides: Partial<Request> = {}): Request => {
  const { headers: overrideHeaders, ...restOverrides } = overrides;

  const headers = {
    host: 'localhost:3000',
    ...(overrideHeaders as Record<string, unknown>),
  };

  const req = {
    headers,
    params: {},
    query: {},
    body: {},
    protocol: 'http',
    originalUrl: '/test/sse',
    ...restOverrides,
  } as Request;

  req.params = req.params || {};
  req.query = req.query || {};
  req.body = req.body || {};

  return req;
};

const createMockResponse = (): MockResponse => {
  const headers: Record<string, string> = {};

  const res = {
    status: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    end: jest.fn().mockReturnThis(),
    setHeader: jest.fn((key: string, value: string) => {
      headers[key] = value;
      return res;
    }),
    on: jest.fn(),
    headersStore: headers,
  } as unknown as MockResponse;

  return res;
};

const expectBearerUnauthorized = (
  res: MockResponse,
  description: 'No authorization provided' | 'Invalid bearer token',
): void => {
  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json).toHaveBeenCalledWith({
    error: 'invalid_token',
    error_description: description,
    resource_metadata: EXPECTED_METADATA_URL,
  });
  expect(res.setHeader).toHaveBeenCalledWith(
    'WWW-Authenticate',
    `Bearer error="invalid_token", error_description="${description}", resource_metadata="${EXPECTED_METADATA_URL}"`,
  );
};

describe('sseService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetMockStreamableHTTPServerTransport();
    (UserContextService.getInstance as jest.MockedFunction<any>).mockReturnValue({
      getCurrentUser: jest.fn(() => ({ username: 'testuser' })),
      hasUser: jest.fn(() => true),
      setCurrentUser: jest.fn(),
      clearCurrentUser: jest.fn(),
    });

    // Reset settings cache to default
    setMockSystemConfig({
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        bearerAuthKey: 'test-key',
        skipAuth: false,
      },
      enableSessionRebuild: false, // Default to false for tests
    });
  });

  describe('bearer authentication', () => {
    it('should return 401 when bearer auth is enabled and no authorization header', async () => {
      const req = createMockRequest({
        params: { group: 'test-group' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expectBearerUnauthorized(res, 'No authorization provided');
    });

    it.each(['/mcp', '/mcp/team', '/alice/mcp/team'])(
      'advertises path-aware metadata for %s',
      async (path) => {
        setMockSystemConfig({ install: { baseUrl: 'https://public.example/hub' } } as any);
        const req = createMockRequest({ originalUrl: `/test${path}?ignored=true` });
        const res = createMockResponse();
        await handleMcpOtherRequest(req, res);
        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.headersStore['WWW-Authenticate']).toContain(
          `resource_metadata="https://public.example/.well-known/oauth-protected-resource/hub${path}"`,
        );
      },
    );

    it('should pass when bearer auth is disabled', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const req = createMockRequest({
        params: { group: 'test-group' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(res.status).not.toHaveBeenCalledWith(401);
      expect(SSEServerTransport).toHaveBeenCalled();
    });

    it('should return 401 when bearer auth is enabled but no authorization header', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
      });

      const req = createMockRequest();
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expectBearerUnauthorized(res, 'No authorization provided');
    });

    it('should return 401 when bearer auth is enabled with invalid token', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
      });

      const req = createMockRequest({
        headers: { authorization: 'Bearer invalid-token' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expectBearerUnauthorized(res, 'Invalid bearer token');
    });

    it('should pass when bearer auth is enabled with valid token', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
      });

      const req = createMockRequest({
        headers: { authorization: 'Bearer test-key' },
        params: { group: 'test-group' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(res.status).not.toHaveBeenCalledWith(401);
      expect(SSEServerTransport).toHaveBeenCalled();
    });

    it('should accept a configurable bearer auth header name', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          bearerAuthHeaderName: 'X-MCP-Authorization',
          skipAuth: false,
        },
      });

      const req = createMockRequest({
        headers: { 'x-mcp-authorization': 'Bearer test-key' },
        params: { group: 'test-group' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(res.status).not.toHaveBeenCalledWith(401);
      expect(SSEServerTransport).toHaveBeenCalled();
    });

    it('should allow group-scoped bearer keys on smart routing group paths (issue #784)', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'group-token',
          skipAuth: false,
        },
      });

      (getBearerKeyDao as jest.MockedFunction<any>).mockReturnValueOnce({
        findEnabled: jest.fn().mockResolvedValue([
          {
            id: 'smart-group-key-id',
            name: 'smart-group-key',
            token: 'group-token',
            enabled: true,
            accessType: 'groups',
            allowedGroups: ['my-group'],
            allowedServers: [],
          },
        ]),
      });

      (getGroupDao as jest.MockedFunction<any>).mockReturnValueOnce({
        findByName: jest
          .fn()
          .mockImplementation((name: string) =>
            name === 'my-group'
              ? Promise.resolve({ id: 'my-group-id', name: 'my-group', servers: [] })
              : Promise.resolve(null),
          ),
        findById: jest.fn().mockResolvedValue(null),
      });

      const req = createMockRequest({
        headers: { authorization: 'Bearer group-token' },
        params: { group: '$smart/my-group' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(res.status).not.toHaveBeenCalledWith(401);
      expect(SSEServerTransport).toHaveBeenCalled();
    });

    it('restores user context from a user-level key on the unified MCP route', async () => {
      (getBearerKeyDao as jest.MockedFunction<any>).mockReturnValueOnce({
        findEnabled: jest.fn().mockResolvedValue([
          {
            id: 'alice-key-id',
            name: 'alice-key',
            token: 'alice-token',
            enabled: true,
            kind: 'user',
            owner: 'alice',
            accessType: 'all',
          },
        ]),
      });
      (getUserDao as jest.MockedFunction<any>).mockReturnValueOnce({
        findByUsername: jest.fn().mockResolvedValue({
          username: 'alice',
          password: '',
          isAdmin: false,
        }),
      });
      const setCurrentUser = jest.fn();
      (UserContextService.getInstance as jest.MockedFunction<any>).mockReturnValue({
        getCurrentUser: jest.fn(() => null),
        hasUser: jest.fn(() => false),
        setCurrentUser,
        clearCurrentUser: jest.fn(),
      });
      const req = createMockRequest({
        headers: { authorization: 'Bearer alice-token' },
        params: {},
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(res.status).not.toHaveBeenCalledWith(401);
      expect(setCurrentUser).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'alice', isAdmin: false }),
      );
      expect(SSEServerTransport).toHaveBeenCalled();
    });

    it('blocks a suspended key owner and accepts the same key after reactivation', async () => {
      const key = {
        id: 'alice-key-id',
        name: 'alice-key',
        token: 'alice-token',
        enabled: true,
        kind: 'user',
        owner: 'alice',
        accessType: 'all',
      };
      const owner = { username: 'alice', password: '', isAdmin: false, disabled: true };
      const keyDao = jest.fn().mockResolvedValue([key]);
      const findByUsername = jest.fn().mockResolvedValue(owner);
      const req = createMockRequest({ headers: { authorization: 'Bearer alice-token' } });
      const authenticate = () => {
        (getBearerKeyDao as jest.MockedFunction<any>).mockReturnValueOnce({ findEnabled: keyDao });
        (getUserDao as jest.MockedFunction<any>).mockReturnValueOnce({ findByUsername });
        return validateBearerAuth(req);
      };

      expect(await authenticate()).toMatchObject({ valid: false, reason: 'invalid' });
      owner.disabled = false;
      expect(await authenticate()).toMatchObject({ valid: true, user: { username: 'alice' } });
    });

    it('rejects a user-level key when the username path does not match its owner', async () => {
      (getBearerKeyDao as jest.MockedFunction<any>).mockReturnValueOnce({
        findEnabled: jest.fn().mockResolvedValue([
          {
            id: 'alice-key-id',
            name: 'alice-key',
            token: 'alice-token',
            enabled: true,
            kind: 'user',
            owner: 'alice',
            accessType: 'all',
          },
        ]),
      });
      (getUserDao as jest.MockedFunction<any>).mockReturnValueOnce({
        findByUsername: jest.fn().mockResolvedValue({
          username: 'alice',
          password: '',
          isAdmin: false,
        }),
      });
      const req = createMockRequest({
        headers: { authorization: 'Bearer alice-token' },
        params: { user: 'bob' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'forbidden',
        error_description: 'Bearer key owner does not match the requested user',
      });
    });
  });

  describe('getGroup', () => {
    it('should return empty string for non-existent session', () => {
      const result = getGroup('non-existent-session');
      expect(result).toBe('');
    });

    it('should return group for existing session', () => {
      // This would need to be tested after a connection is established
      // For now, testing the default behavior
      const result = getGroup('test-session');
      expect(result).toBe('');
    });
  });

  describe('getConnectionCount', () => {
    it('should return current number of connections', () => {
      const count = getConnectionCount();
      // The count may be > 0 due to previous tests since transports is module-level
      expect(typeof count).toBe('number');
      expect(count).toBeGreaterThanOrEqual(0);
    });
  });

  describe('handleSseConnection', () => {
    it('should reject global routes when disabled', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: false,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: '',
          skipAuth: false,
        },
      });

      const req = createMockRequest(); // No group in params
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.send).toHaveBeenCalledWith(
        'Global routes are disabled. Please specify a group ID.',
      );
    });

    it('should create SSE transport for valid request', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const req = createMockRequest({
        params: { group: 'test-group' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(SSEServerTransport).toHaveBeenCalledWith('/test/testuser/messages', res);
      expect(getMcpServer).toHaveBeenCalledWith('test-session-id', 'test-group');
    });

    it('should handle user context correctly', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const mockGetCurrentUser = jest.fn(() => ({ username: 'testuser2' }));
      (UserContextService.getInstance as jest.MockedFunction<any>).mockReturnValue({
        getCurrentUser: mockGetCurrentUser,
      });

      const req = createMockRequest({
        params: { group: 'test-group' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(mockGetCurrentUser).toHaveBeenCalled();
      expect(SSEServerTransport).toHaveBeenCalledWith('/test/testuser2/messages', res);
    });

    it('should handle anonymous user correctly', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const mockGetCurrentUser = jest.fn(() => null);
      (UserContextService.getInstance as jest.MockedFunction<any>).mockReturnValue({
        getCurrentUser: mockGetCurrentUser,
      });

      const req = createMockRequest({
        params: { group: 'test-group' },
      });
      const res = createMockResponse();

      await handleSseConnection(req, res);

      expect(mockGetCurrentUser).toHaveBeenCalled();
      expect(SSEServerTransport).toHaveBeenCalledWith('/test/messages', res);
    });
  });

  describe('handleSseMessage', () => {
    it('should return 400 when sessionId is missing', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const req = createMockRequest({
        query: {}, // No sessionId
      });
      const res = createMockResponse();

      await handleSseMessage(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith('Missing sessionId parameter');
    });

    it('should return 404 when transport not found', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const req = createMockRequest({
        query: { sessionId: 'non-existent-session' },
      });
      const res = createMockResponse();

      await handleSseMessage(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.send).toHaveBeenCalledWith('No transport found for sessionId');
    });

    it('should return 401 when bearer auth fails', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
      });

      const req = createMockRequest({
        query: { sessionId: 'test-session' },
      });
      const res = createMockResponse();

      await handleSseMessage(req, res);

      expectBearerUnauthorized(res, 'No authorization provided');
    });

    it('should allow group-scoped bearer key on global /messages when session has group context (issue #656)', async () => {
      // Regression test: a group-scoped bearer token must NOT receive 401 when the
      // client posts to the global /messages endpoint after connecting via /sse/:group.
      // Before the fix, req.params.group was empty on the global route so
      // isBearerKeyAllowedForRequest returned false → 401.
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'group-token',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      // Override bearer key DAO to return a groups-scoped key for this test only
      (getBearerKeyDao as jest.MockedFunction<any>).mockReturnValueOnce({
        findEnabled: jest.fn().mockResolvedValue([
          {
            id: 'group-key-id',
            name: 'group-key',
            token: 'group-token',
            enabled: true,
            accessType: 'groups',
            allowedGroups: ['my-group'],
            allowedServers: [],
          },
        ]),
      });

      // Override group DAO so isBearerKeyAllowedForRequest can find the group for this test only
      (getGroupDao as jest.MockedFunction<any>).mockReturnValueOnce({
        findByName: jest
          .fn()
          .mockImplementation((name: string) =>
            name === 'my-group'
              ? Promise.resolve({ id: 'group-uuid', name: 'my-group', servers: [] })
              : Promise.resolve(null),
          ),
        findById: jest.fn().mockResolvedValue(null),
      });

      // Pre-populate transports as if /sse/my-group had already been connected
      const mockSSETransport = {
        sessionId: 'group-session-id',
        handlePostMessage: jest.fn().mockResolvedValue(undefined),
      };
      transports['group-session-id'] = {
        transport: mockSSETransport as any,
        group: 'my-group',
        keyId: 'group-key-id',
        keyName: 'group-key',
      };

      const req = createMockRequest({
        // Global /messages route – no group in params (the bug scenario)
        params: {},
        query: { sessionId: 'group-session-id' },
        headers: { authorization: 'Bearer group-token' },
      });
      const res = createMockResponse();

      await handleSseMessage(req, res);

      // Must NOT return 401
      expect(res.status).not.toHaveBeenCalledWith(401);
      // Transport's handlePostMessage should have been invoked
      expect(mockSSETransport.handlePostMessage).toHaveBeenCalledWith(req, res);

      // Cleanup
      delete transports['group-session-id'];
    });

    it('validates the follow-up POST against the protected resource recorded on the SSE GET', async () => {
      // Regression (P1): a legacy SSE client authenticates GET /sse/:group and
      // then posts to /messages?sessionId=... The two requests have different
      // URLs; the POST must reuse the GET's protected-resource URI, otherwise
      // the correctly issued token is rejected with 401.
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: '',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const mockResolveOAuthUserFromToken = resolveOAuthUserFromToken as jest.MockedFunction<
        typeof resolveOAuthUserFromToken
      >;
      mockResolveOAuthUserFromToken.mockClear();
      mockResolveOAuthUserFromToken.mockResolvedValue({ username: 'testuser' } as any);

      // 1) Open the SSE connection. sessionId from the mocked transport is 'test-session-id'.
      const connectReq = createMockRequest({ originalUrl: '/test/sse' });
      const connectRes = createMockResponse();
      await handleSseConnection(connectReq, connectRes);

      const session = transports['test-session-id'];
      expect(session).toBeDefined();
      expect(session.resourceUri).toBe('http://localhost:3000/test/sse');

      // 2) Follow-up POST hits a different path (/test/messages) with the same token.
      const messageReq = createMockRequest({
        originalUrl: '/test/messages',
        query: { sessionId: 'test-session-id' },
        headers: { authorization: 'Bearer oauth-token' },
      });
      const messageRes = createMockResponse();
      await handleSseMessage(messageReq, messageRes);

      // Bearer validation must use the session's resource URI, not the POST path.
      expect(mockResolveOAuthUserFromToken).toHaveBeenCalledWith(
        'oauth-token',
        'http://localhost:3000/test/sse',
      );
      expect(messageRes.status).not.toHaveBeenCalledWith(401);
      expect(session.transport.handlePostMessage).toHaveBeenCalledWith(messageReq, messageRes);

      delete transports['test-session-id'];
    });

    it('does not reuse a legacy SSE session audience for stateless MCP bearer validation', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: '',
          skipAuth: false,
        },
      });
      const mockResolveOAuthUserFromToken = resolveOAuthUserFromToken as jest.MockedFunction<
        typeof resolveOAuthUserFromToken
      >;
      mockResolveOAuthUserFromToken.mockClear();
      mockResolveOAuthUserFromToken.mockResolvedValue({ username: 'testuser' } as any);
      transports['test-session-id'] = { resourceUri: 'http://localhost:3000/test/sse' } as any;

      const req = createMockRequest({
        originalUrl: '/test/mcp',
        headers: {
          authorization: 'Bearer oauth-token',
          'mcp-session-id': 'test-session-id',
        },
      });
      await validateBearerAuth(req, undefined, { stateless: true });

      expect(mockResolveOAuthUserFromToken).toHaveBeenCalledWith(
        'oauth-token',
        'http://localhost:3000/test/mcp',
      );
      delete transports['test-session-id'];
    });
  });

  describe('handleMcpPostRequest', () => {
    it('should reject global routes when disabled', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: false,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: '',
          skipAuth: false,
        },
      });

      const req = createMockRequest({
        params: {}, // No group
        body: { method: 'initialize' },
      });
      const res = createMockResponse();

      await handleMcpPostRequest(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.send).toHaveBeenCalledWith(
        'Global routes are disabled. Please specify a group ID.',
      );
    });

    it('should create new transport for initialize request without sessionId', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const req = createMockRequest({
        params: { group: 'test-group' },
        body: { method: 'initialize' },
      });
      const res = createMockResponse();

      await handleMcpPostRequest(req, res);

      expect(NodeStreamableHTTPServerTransport).toHaveBeenCalled();
      expect(getMcpServer).toHaveBeenCalled();
    });

    it('should return error when session rebuild is disabled and session is invalid', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const req = createMockRequest({
        params: { group: 'test-group' },
        headers: { 'mcp-session-id': 'invalid-session' },
        body: { method: 'someMethod' },
      });
      const res = createMockResponse();

      await handleMcpPostRequest(req, res);

      // When session rebuild is disabled, invalid sessions should return an error
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Session not found. Please reinitialize the session.',
        },
        id: null,
      });
    });

    it('should transparently rebuild a missing owner-bound session when enabled', async () => {
      // Enable session rebuild for this test
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: true, // Enable session rebuild
      });

      const ownerBoundSessionId = createOwnerBoundSessionId({ username: 'testuser' });
      const req = createMockRequest({
        params: { group: 'test-group' },
        headers: { 'mcp-session-id': ownerBoundSessionId },
        body: { method: 'someMethod' },
      });
      const res = createMockResponse();

      await handleMcpPostRequest(req, res);

      // With session rebuild enabled, owner-bound sessions should be transparently rebuilt
      expect(NodeStreamableHTTPServerTransport).toHaveBeenCalled();
      const mockInstance = (
        NodeStreamableHTTPServerTransport as jest.MockedClass<
          typeof NodeStreamableHTTPServerTransport
        >
      ).mock.results[0].value as typeof mockStreamableHTTPServerTransport;
      expect(mockInstance.handleRequest).toHaveBeenCalledWith(req, res, req.body);
    });

    it('requires a fresh handshake when session rebuild lacks a matching owner binding', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: true,
      });

      for (const sessionId of [
        'unbound-legacy-session',
        createOwnerBoundSessionId({ username: 'different-user' }),
      ]) {
        const req = createMockRequest({
          params: { group: 'test-group' },
          headers: { 'mcp-session-id': sessionId },
          body: { method: 'tools/list' },
        });
        const res = createMockResponse();

        await handleMcpPostRequest(req, res);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(NodeStreamableHTTPServerTransport).not.toHaveBeenCalled();
      }
    });

    it('requires reinitialization on another replica even when session rebuild is enabled', async () => {
      const previous = process.env.MCPHUB_REPLICA_MODE;
      process.env.MCPHUB_REPLICA_MODE = 'true';
      try {
        setMockSystemConfig({
          routing: { enableGlobalRoute: true, enableBearerAuth: false },
          enableSessionRebuild: true,
        });
        const req = createMockRequest({
          params: { group: 'test-group' },
          headers: { 'mcp-session-id': 'other-node-session' },
          body: { method: 'tools/list' },
        });
        const res = createMockResponse();
        await handleMcpPostRequest(req, res);
        expect(res.status).toHaveBeenCalledWith(404);
        expect(NodeStreamableHTTPServerTransport).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.MCPHUB_REPLICA_MODE;
        else process.env.MCPHUB_REPLICA_MODE = previous;
      }
    });

    it('should rebuild sessions without issuing synthetic initialize requests', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: true,
      });

      const rebuiltSessionId = createOwnerBoundSessionId({ username: 'testuser' });
      const req = createMockRequest({
        params: { group: 'test-group' },
        headers: { 'mcp-session-id': rebuiltSessionId },
        body: {
          method: 'tools/call',
          params: {
            name: 'test-server::get_current_time',
            arguments: {},
          },
        },
      });
      const res = createMockResponse();

      await handleMcpPostRequest(req, res);

      expect(mockStreamableHTTPServerTransport._webStandardTransport.sessionId).toBe(
        rebuiltSessionId,
      );
      expect(mockStreamableHTTPServerTransport._webStandardTransport._initialized).toBe(true);
      expect(mockStreamableHTTPServerTransport.handleRequest).toHaveBeenCalledTimes(1);
      expect(mockStreamableHTTPServerTransport.handleRequest).toHaveBeenCalledWith(
        req,
        res,
        req.body,
      );
    });

    it('should return an explicit session-not-found error when rebuilt transport is still not initialized', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: true,
      });

      mockStreamableHTTPServerTransport.handleRequest.mockRejectedValueOnce(
        new Error('Server not initialized'),
      );

      const brokenSessionId = createOwnerBoundSessionId({ username: 'testuser' });
      const req = createMockRequest({
        params: { group: 'test-group' },
        headers: { 'mcp-session-id': brokenSessionId },
        body: {
          method: 'tools/call',
          params: {
            name: 'test-server::get_current_time',
            arguments: {},
          },
        },
      });
      const res = createMockResponse();

      await handleMcpPostRequest(req, res);

      expect(mockStreamableHTTPServerTransport.handleRequest).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Session not found. Please reinitialize the session.',
        },
        id: null,
      });
      expect(transports[brokenSessionId]).toBeUndefined();
    });

    it('should return 401 when bearer auth fails', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
      });

      const req = createMockRequest({
        params: { group: 'test-group' },
        body: { method: 'initialize' },
      });
      const res = createMockResponse();

      await handleMcpPostRequest(req, res);

      expectBearerUnauthorized(res, 'No authorization provided');
    });

    it('should acknowledge session-less notification requests without returning 400', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      (isInitializeRequest as jest.MockedFunction<any>).mockReturnValue(false);

      const req = createMockRequest({
        params: { group: 'test-group' },
        body: { method: 'notifications/roots/list_changed' },
      });
      const res = createMockResponse();

      await handleMcpPostRequest(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.end).toHaveBeenCalled();
      expect(NodeStreamableHTTPServerTransport).not.toHaveBeenCalled();
    });

    describe('bearer key group scope escalation (GHSA-454m-4vm6-842f)', () => {
      // Regression tests for the "any-overlap" group authorization flaw:
      // a servers/custom-scoped bearer key must NOT gain access to every server
      // in a group just because one group member appears in allowedServers.
      const postToTeamGroup = async (key: Record<string, unknown>) => {
        (getBearerKeyDao as jest.MockedFunction<any>).mockReturnValueOnce({
          findEnabled: jest.fn().mockResolvedValue([key]),
        });
        (getGroupDao as jest.MockedFunction<any>).mockReturnValueOnce({
          findByName: jest.fn().mockImplementation((name: string) =>
            name === 'team-group'
              ? Promise.resolve({
                  id: 'team-group-uuid',
                  name: 'team-group',
                  servers: ['public-server', 'secret-server'],
                })
              : Promise.resolve(null),
          ),
          findById: jest.fn().mockResolvedValue(null),
        });

        setMockSystemConfig({
          routing: {
            enableGlobalRoute: true,
            enableGroupNameRoute: true,
            enableBearerAuth: true,
            bearerAuthKey: 'scoped-token',
            skipAuth: false,
          },
          enableSessionRebuild: false,
        });

        const req = createMockRequest({
          params: { group: 'team-group' },
          body: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
          headers: { authorization: 'Bearer scoped-token' },
        });
        const res = createMockResponse();

        await handleMcpPostRequest(req, res);
        return res;
      };

      const scopedKey = (overrides: Record<string, unknown> = {}) => ({
        id: 'key-1',
        name: 'contractor-key',
        token: 'scoped-token',
        enabled: true,
        accessType: 'servers',
        allowedGroups: [],
        allowedServers: ['public-server'],
        ...overrides,
      });

      it('denies a servers-scoped key access to a group containing a non-allowed server', async () => {
        // Key is only granted public-server, but team-group also contains secret-server.
        const res = await postToTeamGroup(scopedKey());
        expectBearerUnauthorized(res, 'Invalid bearer token');
      });

      it('denies a custom-scoped key whose allowedServers overlap only partially with a group', async () => {
        const res = await postToTeamGroup(scopedKey({ accessType: 'custom', allowedGroups: [] }));
        expectBearerUnauthorized(res, 'Invalid bearer token');
      });

      it('allows a servers-scoped key when every server in the group is allowed', async () => {
        const res = await postToTeamGroup(
          scopedKey({ allowedServers: ['public-server', 'secret-server'] }),
        );
        expect(res.status).not.toHaveBeenCalledWith(401);
      });

      it('allows a custom-scoped key when the group itself is in allowedGroups', async () => {
        const res = await postToTeamGroup(
          scopedKey({
            accessType: 'custom',
            allowedGroups: ['team-group'],
            allowedServers: [],
          }),
        );
        expect(res.status).not.toHaveBeenCalledWith(401);
      });

      it('denies a servers-scoped key for an empty group (no servers to contain)', async () => {
        (getBearerKeyDao as jest.MockedFunction<any>).mockReturnValueOnce({
          findEnabled: jest.fn().mockResolvedValue([scopedKey()]),
        });
        (getGroupDao as jest.MockedFunction<any>).mockReturnValueOnce({
          findByName: jest
            .fn()
            .mockImplementation((name: string) =>
              name === 'empty-group'
                ? Promise.resolve({ id: 'empty-group-uuid', name: 'empty-group', servers: [] })
                : Promise.resolve(null),
            ),
          findById: jest.fn().mockResolvedValue(null),
        });

        setMockSystemConfig({
          routing: {
            enableGlobalRoute: true,
            enableGroupNameRoute: true,
            enableBearerAuth: true,
            bearerAuthKey: 'scoped-token',
            skipAuth: false,
          },
          enableSessionRebuild: false,
        });

        const req = createMockRequest({
          params: { group: 'empty-group' },
          body: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
          headers: { authorization: 'Bearer scoped-token' },
        });
        const res = createMockResponse();

        await handleMcpPostRequest(req, res);
        expectBearerUnauthorized(res, 'Invalid bearer token');
      });
    });

    describe('bearer key exclude scope (issue #1402)', () => {
      const excludeKey = (overrides: Record<string, unknown> = {}) => ({
        id: 'exclude-key',
        name: 'all-except-key',
        token: 'exclude-token',
        enabled: true,
        kind: 'system',
        accessType: 'exclude',
        allowedGroups: [],
        allowedServers: [],
        excludedGroups: [],
        excludedServers: ['secret-server'],
        ...overrides,
      });

      const groupDaoFor = (
        groups: Record<string, { id: string; name: string; servers: string[] }>,
      ) => ({
        findByName: jest.fn((name: string) => Promise.resolve(groups[name] ?? null)),
        findById: jest.fn((id: string) =>
          Promise.resolve(Object.values(groups).find((group) => group.id === id) ?? null),
        ),
      });

      const post = async (
        key: Record<string, unknown>,
        group: string | undefined,
        queueGroupDao: Array<Record<string, unknown>> = [],
      ) => {
        (getBearerKeyDao as jest.MockedFunction<any>).mockReturnValueOnce({
          findEnabled: jest.fn().mockResolvedValue([key]),
        });
        for (const dao of queueGroupDao) {
          (getGroupDao as jest.MockedFunction<any>).mockReturnValueOnce(dao);
        }
        setMockSystemConfig({
          routing: {
            enableGlobalRoute: true,
            enableGroupNameRoute: true,
            enableBearerAuth: true,
            bearerAuthKey: 'exclude-token',
            skipAuth: false,
          },
          enableSessionRebuild: false,
        });

        const req = createMockRequest({
          params: group === undefined ? {} : { group },
          body: { jsonrpc: '2.0', method: 'initialize', id: 1 },
          headers: { authorization: 'Bearer exclude-token' },
        });
        const res = createMockResponse();
        await handleMcpPostRequest(req, res);
        return res;
      };

      it('allows the global /mcp route', async () => {
        const res = await post(excludeKey(), undefined);
        expect(res.status).not.toHaveBeenCalledWith(401);
      });

      it('allows the global /mcp/$smart route', async () => {
        const res = await post(excludeKey(), '$smart');
        expect(res.status).not.toHaveBeenCalledWith(401);
      });

      it('denies a route to an excluded server', async () => {
        (getServerDao as jest.MockedFunction<any>).mockReturnValueOnce({
          findById: jest.fn().mockResolvedValue({ name: 'secret-server' }),
        });
        const res = await post(excludeKey(), 'secret-server');
        expectBearerUnauthorized(res, 'Invalid bearer token');
      });

      it('allows a route to a server that is not excluded', async () => {
        (getServerDao as jest.MockedFunction<any>).mockReturnValueOnce({
          findById: jest.fn().mockResolvedValue({ name: 'public-server' }),
        });
        const res = await post(excludeKey(), 'public-server');
        expect(res.status).not.toHaveBeenCalledWith(401);
      });

      it('denies a route to an excluded group', async () => {
        const blocked = { id: 'blocked-uuid', name: 'blocked-group', servers: ['public-server'] };
        const dao = groupDaoFor({ 'blocked-group': blocked });
        const res = await post(
          excludeKey({ excludedGroups: ['blocked-group'], excludedServers: [] }),
          'blocked-group',
          [dao, dao],
        );
        expectBearerUnauthorized(res, 'Invalid bearer token');
      });

      it('allows a non-excluded group and hides only its excluded members', async () => {
        const mixed = {
          id: 'mixed-uuid',
          name: 'mixed-group',
          servers: ['public-server', 'secret-server'],
        };
        const dao = groupDaoFor({ 'mixed-group': mixed });
        const res = await post(excludeKey(), 'mixed-group', [dao]);
        expect(res.status).not.toHaveBeenCalledWith(401);
      });

      it('denies a group whose members are all excluded', async () => {
        const blockedSet = {
          id: 'blocked-set-uuid',
          name: 'blocked-set',
          servers: ['secret-server'],
        };
        const dao = groupDaoFor({ 'blocked-set': blockedSet });
        const res = await post(excludeKey(), 'blocked-set', [dao]);
        expectBearerUnauthorized(res, 'Invalid bearer token');
      });

      it('excludes a server that belongs to an excluded group', async () => {
        const blocked = { id: 'blocked-uuid', name: 'blocked-group', servers: ['shared-server'] };
        const dao = groupDaoFor({ 'blocked-group': blocked });
        (getServerDao as jest.MockedFunction<any>).mockReturnValueOnce({
          findById: jest.fn().mockResolvedValue({ name: 'shared-server' }),
        });
        const res = await post(
          excludeKey({ excludedGroups: ['blocked-group'], excludedServers: [] }),
          'shared-server',
          [dao, dao],
        );
        expectBearerUnauthorized(res, 'Invalid bearer token');
      });
    });
  });

  describe('handleMcpOtherRequest', () => {
    it('should return 400 for missing session ID', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: false,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false,
      });

      const req = createMockRequest({
        headers: {}, // No mcp-session-id
      });
      const res = createMockResponse();

      await handleMcpOtherRequest(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith('Invalid or missing session ID');
    });
    it('should return error when session rebuild is disabled in handleMcpOtherRequest', async () => {
      // Clear transports before test
      Object.keys(transports).forEach((key) => delete transports[key]);

      // Enable bearer auth for this test
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: false, // Disable session rebuild
      });

      // Mock user context to exist
      const mockGetCurrentUser = jest.fn(() => ({ username: 'testuser' }));
      (UserContextService.getInstance as jest.MockedFunction<any>).mockReturnValue({
        getCurrentUser: mockGetCurrentUser,
      });

      const req = createMockRequest({
        headers: {
          'mcp-session-id': 'invalid-session',
          authorization: 'Bearer test-key',
        },
        params: { group: 'test-group' },
      });
      const res = createMockResponse();

      await handleMcpOtherRequest(req, res);

      // Should return 404 error when session rebuild is disabled
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.send).toHaveBeenCalledWith('Session not found. Please reinitialize the session.');
    });

    it('should transparently rebuild owner-bound session in handleMcpOtherRequest when enabled', async () => {
      // Enable bearer auth and session rebuild for this test
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: true, // Enable session rebuild
      });

      const ownerBoundSessionId = createOwnerBoundSessionId({
        username: 'testuser',
        keyId: 'test-key-id',
      });
      const req = createMockRequest({
        headers: {
          'mcp-session-id': ownerBoundSessionId,
          authorization: 'Bearer test-key',
        },
      });
      const res = createMockResponse();

      await handleMcpOtherRequest(req, res);

      // Should not return 400 error, but instead transparently rebuild the session
      expect(res.status).not.toHaveBeenCalledWith(400);
      expect(res.send).not.toHaveBeenCalledWith('Invalid or missing session ID');

      // Should attempt to handle the request (session was rebuilt)
      expect(mockStreamableHTTPServerTransport.handleRequest).toHaveBeenCalled();
    });

    it('rejects auxiliary session rebuild when owner binding is missing or mismatched', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
        enableSessionRebuild: true,
      });

      for (const sessionId of [
        'unbound-auxiliary-session',
        createOwnerBoundSessionId({ username: 'other-user', keyId: 'test-key-id' }),
      ]) {
        const req = createMockRequest({
          headers: {
            'mcp-session-id': sessionId,
            authorization: 'Bearer test-key',
          },
        });
        const res = createMockResponse();

        await handleMcpOtherRequest(req, res);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(mockStreamableHTTPServerTransport.handleRequest).not.toHaveBeenCalled();
      }
    });

    it('should return 401 when bearer auth fails', async () => {
      setMockSystemConfig({
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'test-key',
          skipAuth: false,
        },
      });

      const req = createMockRequest({
        headers: { 'mcp-session-id': 'test-session' },
      });
      const res = createMockResponse();

      await handleMcpOtherRequest(req, res);

      expectBearerUnauthorized(res, 'No authorization provided');
    });
  });
});
