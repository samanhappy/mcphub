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
import { canViewServers } from '../../frontend/src/utils/navigationPermissions';

const render = (props: Parameters<typeof ProtectedRoute>[0]) =>
  renderToStaticMarkup(createElement(ProtectedRoute, props));

beforeEach(() => {
  mockAuth = { loading: false, isAuthenticated: true, user: { username: 'alice', isAdmin: false } };
  mockCapabilities = null;
  mockLoading = true;
});

describe('ProtectedRoute capability loading', () => {
  it('holds a gated page until the capability report resolves', () => {
    expect(render({ canAccess: canViewServers })).toBe('<span>loading</span>');
  });

  it('renders a guard that opted out of waiting while the report is still unknown', () => {
    // A slow or hanging report must not blank a page the caller may still open.
    expect(render({ canAccess: canViewServers, waitForCapabilities: false })).toBe(
      '<span>outlet</span>',
    );
  });

  it('redirects that guard once the resolved report denies', () => {
    mockLoading = false;
    mockCapabilities = { 'server.list': 'deny' };
    expect(render({ canAccess: canViewServers, waitForCapabilities: false })).toBe(
      '<span>redirect:/</span>',
    );
  });

  it('still blocks while the session itself is loading', () => {
    mockAuth = { loading: true, isAuthenticated: false, user: null };
    expect(render({ canAccess: canViewServers, waitForCapabilities: false })).toBe(
      '<span>loading</span>',
    );
  });

  it('sends an unauthenticated visitor to the login page', () => {
    mockAuth = { loading: false, isAuthenticated: false, user: null };
    expect(render({ canAccess: canViewServers, waitForCapabilities: false })).toBe(
      '<span>redirect:/login</span>',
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
    ).toBe('<span>redirect:/</span>');
  });
});
