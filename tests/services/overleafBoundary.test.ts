import { createHmac } from 'node:crypto';
import { makeOverleafVerifier } from '../../src/services/overleafAssertion.js';
import {
  isOverleafPrincipal, isOverleafResource, parseOverleafReturn, overleafDenied,
  shadowDashboardAllowed,
} from '../../src/services/overleafBoundary.js';
import type { AuthorizationRequest } from '../../src/services/authorization/types.js';

const hub = 'https://hub.example.invalid';
const principal = { username: 'ol_' + 'a'.repeat(24), isAdmin: false, userGroups: [], credentialEligible: true };
const request = (serverName: string, action: AuthorizationRequest['action']): AuthorizationRequest => ({
  subject: { authMethod: 'oauth_server', principal },
  action, resource: { type: 'server', serverName },
  context: { routeKind: 'mcp_server' },
});

describe('Overleaf boundary', () => {
  it('intersects the existing policy with an exact server and action', () => {
    expect(isOverleafPrincipal(principal)).toBe(true);
    expect(overleafDenied(request('overleaf', 'tool.invoke'))).toBe(false);
    expect(overleafDenied(request('other', 'tool.invoke'))).toBe(true);
    expect(overleafDenied(request('overleaf', 'server.manage'))).toBe(true);
    expect(overleafDenied(request('overleaf', 'key.self.create'))).toBe(true);
    expect(overleafDenied({ ...request('other', 'tool.invoke'), subject: {
      authMethod: 'oauth_server', principal: { ...principal, username: 'ordinary' },
    }})).toBe(false);
  });
  it('keeps only the exact self-binding PUT authorization available to the restricted JWT principal', () => {
    const binding: AuthorizationRequest = {
      subject: { authMethod: 'dashboard_jwt', principal },
      action: 'credential.self.manage',
      resource: { type: 'server', serverName: 'overleaf' },
      context: { routeKind: 'dashboard_api' },
    };
    expect(overleafDenied(binding)).toBe(false);
    expect(overleafDenied({ ...binding, resource: { type: 'system' } })).toBe(true);
    expect(overleafDenied({ ...binding, resource: { type: 'server', serverName: 'other' } })).toBe(true);
    expect(overleafDenied({ ...binding, subject: { ...binding.subject, authMethod: 'oauth_server' } })).toBe(true);
    expect(overleafDenied({ ...binding, subject: { ...binding.subject, principal: { ...principal, isAdmin: true } } })).toBe(true);
  });
  it('allows only the two exact dashboard routes', () => {
    expect(shadowDashboardAllowed('GET', '/api/auth/user', '')).toBe(true);
    expect(shadowDashboardAllowed('PUT', '/api/credentials/overleaf', '')).toBe(true);
    expect(shadowDashboardAllowed('GET', '/api/servers', '')).toBe(false);
    expect(shadowDashboardAllowed('PUT', '/api/credentials/other', '')).toBe(false);
  });
  it('rejects duplicate parameters, query credentials, and other resources', () => {
    const url = hub + '/oauth/authorize?client_id=test&redirect_uri=https%3A%2F%2Fclient.example.invalid%2Fcallback&response_type=code&resource=' + hub + '/mcp/overleaf';
    expect(isOverleafResource(hub + '/mcp/overleaf', hub)).toBe(true);
    expect(parseOverleafReturn(url, hub)).not.toBeNull();
    expect(parseOverleafReturn(url + '&token=synthetic', hub)).toBeNull();
    expect(parseOverleafReturn(url + '&client_id=duplicate', hub)).toBeNull();
    expect(parseOverleafReturn(url.replace('/mcp/overleaf', '/mcp/other'), hub)).toBeNull();
  });
  it('verifies synthetic assertions without contacting any account store', () => {
    const key = Buffer.alloc(32, 7), now = 1700000000000;
    const verify = makeOverleafVerifier(key, () => now);
    const body = { id: 'a'.repeat(24), nonce: 'b'.repeat(32), ts: now, password: 'Aa9!' + 'x'.repeat(43) };
    const signature = createHmac('sha256', key).update(
      ['overleaf-provision-v1', body.id, body.nonce, String(body.ts), body.password].join('\n'),
    ).digest('hex');
    expect(verify(body, '0'.repeat(64))).toBeNull();
    expect(verify({ ...body, id: 'admin' }, signature)).toBeNull();
    expect(verify(body, signature)).toEqual(body);
    expect(verify(body, signature)).toBeNull();
    expect(verify({ ...body, ts: now - 60_001 }, signature)).toBeNull();
  });
});
