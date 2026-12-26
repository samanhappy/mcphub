import { getInitialRouteKey } from '../../frontend/src/utils/routeMembers';
import type { RouteValidationStatus } from '../../frontend/src/types';

const status = (
  members: Array<[synonym: string, status: 'ok' | 'error' | 'unavailable', isPrimary?: boolean]>,
  defaultRoute?: string,
): RouteValidationStatus => ({
  status: 'ok',
  requireIdentical: true,
  checkedAt: '',
  defaultRoute,
  members: members.map(([synonym, memberStatus, isPrimary = false]) => ({
    synonym,
    status: memberStatus,
    isPrimary,
    checkedAt: '',
  })),
});

describe('getInitialRouteKey', () => {
  it('prefers the default route, then the primary', () => {
    expect(getInitialRouteKey(status([['a', 'ok', true], ['b', 'ok']], 'b'))).toBe('b');
    expect(getInitialRouteKey(status([['b', 'ok'], ['a', 'ok', true]]))).toBe('a');
  });

  it('never picks a member that cannot be called', () => {
    expect(getInitialRouteKey(status([['a', 'ok', true], ['b', 'error']], 'b'))).toBe('a');
    expect(getInitialRouteKey(status([['a', 'unavailable', true]]))).toBe('');
    expect(getInitialRouteKey(undefined)).toBe('');
  });
});
