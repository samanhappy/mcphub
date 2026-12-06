import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

let mockAuth = {
  loading: false,
  isAuthenticated: true,
  user: { username: 'alice', isAdmin: false } as { isAdmin?: boolean } | null,
};
let mockCapabilities: Record<string, string> | null = null;
let mockLoading = true;

jest.mock('react-router-dom', () => ({
  Navigate: ({ to }: { to: string }) => createElement('span', null, `redirect:${to}`),
  Outlet: () => createElement('span', null, 'outlet'),
}));
jest.mock('../../frontend/src/contexts/AuthContext', () => ({
  useAuth: () => ({ auth: mockAuth }),
}));
jest.mock('../../frontend/src/hooks/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: mockCapabilities, loading: mockLoading }),
}));
jest.mock('../../frontend/src/components/ui/AppLoading', () => ({
  __esModule: true,
  default: () => createElement('span', null, 'loading'),
}));

import ProtectedRoute from '../../frontend/src/components/ProtectedRoute';

const render = (props: Parameters<typeof ProtectedRoute>[0]) =>
  renderToStaticMarkup(createElement(ProtectedRoute, props));

beforeEach(() => {
  mockAuth = { loading: false, isAuthenticated: true, user: { username: 'alice', isAdmin: false } };
  mockCapabilities = null;
  mockLoading = true;
});

describe('ProtectedRoute capability loading', () => {
  it('holds a gated page until the capability report resolves', () => {
    expect(render({ canAccess: () => true })).toContain('loading');
  });

  it('renders a guard that opted out of waiting while the report is still unknown', () => {
    // A slow or hanging report must not blank a page the caller may still open;
    // the guard redirects later, once the report denies.
    expect(render({ canAccess: () => true, waitForCapabilities: false })).toContain('outlet');
  });

  it('still redirects once the resolved report denies', () => {
    mockLoading = false;
    mockCapabilities = { 'server.list': 'deny' };
    expect(render({ canAccess: () => false, waitForCapabilities: false })).toContain('redirect:/');
  });

  it('sends an unauthenticated visitor to the login page', () => {
    mockAuth = { loading: false, isAuthenticated: false, user: null };
    expect(render({ canAccess: () => true, waitForCapabilities: false })).toContain(
      'redirect:/login',
    );
  });

  it('fails closed when the access check throws', () => {
    mockLoading = false;
    expect(
      render({
        canAccess: () => {
          throw new Error('boom');
        },
      }),
    ).toContain('redirect:/');
  });
});
