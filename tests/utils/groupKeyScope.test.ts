import { keyHasGroupGrant } from '../../src/utils/groupKeyScope.js';
import type { BearerKey, IGroup } from '../../src/types/index.js';

const group: IGroup = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'team',
  servers: ['srv-a'],
};

const key = (overrides: Partial<BearerKey>): BearerKey => ({
  id: 'key',
  name: 'key',
  enabled: true,
  accessType: 'all',
  ...overrides,
});

describe('keyHasGroupGrant', () => {
  it('grants unrestricted and exclude scopes', () => {
    expect(keyHasGroupGrant(key({ accessType: 'all' }), group)).toBe(true);
    expect(keyHasGroupGrant(key({ accessType: 'exclude', excludedGroups: ['other'] }), group)).toBe(
      true,
    );
    expect(
      keyHasGroupGrant(key({ accessType: 'exclude', excludedGroups: ['team'] }), group),
    ).toBe(false);
    expect(
      keyHasGroupGrant(key({ accessType: 'exclude', excludedGroups: [group.id] }), group),
    ).toBe(false);
  });

  it('matches allowed groups by name or ID for system keys and by ID for user keys', () => {
    expect(keyHasGroupGrant(key({ accessType: 'groups', allowedGroups: ['team'] }), group)).toBe(
      true,
    );
    expect(
      keyHasGroupGrant(key({ accessType: 'groups', allowedGroups: [group.id] }), group),
    ).toBe(true);
    expect(
      keyHasGroupGrant(
        key({ accessType: 'groups', kind: 'user', owner: 'alice', allowedGroups: ['team'] }),
        group,
      ),
    ).toBe(false);
    expect(
      keyHasGroupGrant(
        key({ accessType: 'groups', kind: 'user', owner: 'alice', allowedGroups: [group.id] }),
        group,
      ),
    ).toBe(true);
  });

  it('denies scopes that reach the group only through server containment', () => {
    expect(
      keyHasGroupGrant(key({ accessType: 'servers', allowedServers: ['srv-a'] }), group),
    ).toBe(false);
    expect(
      keyHasGroupGrant(key({ accessType: 'custom', allowedServers: ['srv-a'] }), group),
    ).toBe(false);
    expect(keyHasGroupGrant(key({ accessType: 'custom', allowedGroups: [] }), group)).toBe(false);
    expect(
      keyHasGroupGrant(key({ accessType: 'custom', allowedGroups: [group.id] }), group),
    ).toBe(true);
  });
});
