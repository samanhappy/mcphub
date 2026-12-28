import type { Request } from 'express';
import {
  getProtectedResourceUrlFromMetadataRequest,
  getPublicInstallBaseUrl,
  getPublicResourceUrl,
  getResourceMetadataUrl,
} from '../../src/utils/protectedResource.js';

jest.mock('../../src/config/index.js', () => ({
  __esModule: true,
  default: { basePath: '/internal' },
}));

const originalBaseUrl = process.env.INSTALL_BASE_URL;
afterEach(() => {
  if (originalBaseUrl === undefined) delete process.env.INSTALL_BASE_URL;
  else process.env.INSTALL_BASE_URL = originalBaseUrl;
});

const req = {
  originalUrl: '/internal/mcp/team%20one?session=ignored',
  protocol: 'http',
  headers: {
    host: 'localhost:3000',
    'x-forwarded-host': 'public.example, proxy.internal',
    'x-forwarded-proto': 'https, http',
  },
} as Request;

it('ignores forwarded headers while preserving the deployment prefix without a public URL', () => {
  delete process.env.INSTALL_BASE_URL;
  const resource = getPublicResourceUrl(req);
  expect(resource).toBe('http://localhost:3000/internal/mcp/team%20one');
  expect(getResourceMetadataUrl(resource)).toBe(
    'http://localhost:3000/.well-known/oauth-protected-resource/internal/mcp/team%20one',
  );
});

it('uses the configured environment URL and replaces the internal prefix', () => {
  process.env.INSTALL_BASE_URL = 'https://env.example/external/';
  expect(getPublicResourceUrl(req)).toBe('https://env.example/external/mcp/team%20one');
});

it('strips BASE_PATH case-insensitively so the audience matches the routed endpoint', () => {
  delete process.env.INSTALL_BASE_URL;
  const upper = { ...req, originalUrl: '/INTERNAL/mcp-admin' } as Request;
  expect(getPublicResourceUrl(upper)).toBe('http://localhost:3000/internal/mcp-admin');
  process.env.INSTALL_BASE_URL = 'https://env.example/external';
  expect(getPublicResourceUrl(upper)).toBe('https://env.example/external/mcp-admin');
});

it('prefers stored public settings over the environment and forwarded headers', () => {
  process.env.INSTALL_BASE_URL = 'https://env.example/external';
  expect(getPublicResourceUrl(req, { install: { baseUrl: 'https://settings.example/' } })).toBe(
    'https://settings.example/mcp/team%20one',
  );
});

it('falls back to the instance base URL instead of throwing when no host resolves', () => {
  // Regression: bearer validation derives the token audience from the request.
  // A request without a Host header (internal call, stripped by a proxy) must
  // not crash authentication with "Invalid URL".
  delete process.env.INSTALL_BASE_URL;
  const hostless = {
    originalUrl: '/internal/mcp',
    protocol: 'http',
    headers: {},
  } as Request;
  expect(() => getPublicResourceUrl(hostless)).not.toThrow();
  expect(getPublicResourceUrl(hostless)).toMatch(/^http:\/\//);
});

it('includes BASE_PATH in getPublicInstallBaseUrl when no public URL is configured and strips trailing slashes', () => {
  delete process.env.INSTALL_BASE_URL;
  expect(getPublicInstallBaseUrl(req)).toBe('http://localhost:3000/internal');

  process.env.INSTALL_BASE_URL = 'https://env.example/external/';
  expect(getPublicInstallBaseUrl(req)).toBe('https://env.example/external');
});

describe('getProtectedResourceUrlFromMetadataRequest', () => {
  it('resolves RFC 9728 path-inserted protected resource metadata URLs with BASE_PATH', () => {
    delete process.env.INSTALL_BASE_URL;
    const metadataReq = {
      path: '/.well-known/oauth-protected-resource/internal/mcp',
      params: { resourcePath: 'internal/mcp' },
      protocol: 'https',
      headers: { host: 'example.com' },
    } as unknown as Request;

    expect(getProtectedResourceUrlFromMetadataRequest(metadataReq)).toBe(
      'https://example.com/internal/mcp',
    );
  });

  it('resolves base-path-mounted protected resource metadata URLs without duplicating the prefix', () => {
    process.env.INSTALL_BASE_URL = 'https://example.com/internal';
    const relativeReq = {
      path: '/internal/.well-known/oauth-protected-resource/mcp',
      params: { resourcePath: 'mcp' },
      protocol: 'https',
      headers: { host: 'example.com' },
    } as unknown as Request;
    const fullReq = {
      path: '/internal/.well-known/oauth-protected-resource/internal/mcp',
      params: { resourcePath: 'internal/mcp' },
      protocol: 'https',
      headers: { host: 'example.com' },
    } as unknown as Request;

    expect(getProtectedResourceUrlFromMetadataRequest(relativeReq)).toBe(
      'https://example.com/internal/mcp',
    );
    expect(getProtectedResourceUrlFromMetadataRequest(fullReq)).toBe(
      'https://example.com/internal/mcp',
    );
  });

  it('rejects root well-known paths missing the required prefix and invalid transport paths', () => {
    process.env.INSTALL_BASE_URL = 'https://example.com/internal';
    const missingPrefixReq = {
      path: '/.well-known/oauth-protected-resource/mcp',
      params: { resourcePath: 'mcp' },
      protocol: 'https',
      headers: { host: 'example.com' },
    } as unknown as Request;
    const invalidPathReq = {
      path: '/internal/.well-known/oauth-protected-resource/not-a-transport',
      params: { resourcePath: 'not-a-transport' },
      protocol: 'https',
      headers: { host: 'example.com' },
    } as unknown as Request;

    expect(getProtectedResourceUrlFromMetadataRequest(missingPrefixReq)).toBeUndefined();
    expect(getProtectedResourceUrlFromMetadataRequest(invalidPathReq)).toBeUndefined();
  });
});
