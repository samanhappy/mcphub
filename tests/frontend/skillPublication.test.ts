import { buildSkillPublicationUpdate } from '../../frontend/src/utils/skillPublication';

describe('buildSkillPublicationUpdate', () => {
  it('preserves enabled state on access-only edits when all linked groups are hidden from the owner', () => {
    const payload = buildSkillPublicationUpdate({
      skill: { enabled: true, global: false, groupIds: [] },
      destination: {
        global: false,
        groupIds: [],
        visibility: 'group',
        sharedWithUsers: ['bob'],
        sharedWithUserGroups: [],
      },
      mutableGroupIds: new Set(['alice-group']),
      isAdmin: false,
      enabled: true,
      preserveEnabled: true,
    });

    expect(payload).toEqual({
      enabled: true,
      global: false,
      groupIds: [],
      visibility: 'group',
      sharedWithUsers: ['bob'],
      sharedWithUserGroups: [],
    });
  });

  it('disables publication on scope edits when all visible targets are removed', () => {
    const payload = buildSkillPublicationUpdate({
      skill: { enabled: true, global: false, groupIds: ['alice-group'] },
      destination: {
        global: false,
        groupIds: [],
        visibility: 'private',
        sharedWithUsers: ['bob'],
        sharedWithUserGroups: ['editors'],
      },
      mutableGroupIds: new Set(['alice-group']),
      isAdmin: false,
      enabled: true,
      preserveEnabled: false,
    });

    expect(payload).toEqual({
      enabled: false,
      global: false,
      groupIds: [],
      visibility: 'private',
      sharedWithUsers: [],
      sharedWithUserGroups: [],
    });
  });
});
