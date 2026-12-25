import {
  buildSkillPublicationUpdate,
  skillPublicationFeedbackKey,
  skillPublicationTone,
} from '../../frontend/src/utils/skillPublication';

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

describe('skillPublicationFeedbackKey', () => {
  it('returns publishedSuccess when publishing from unpublished state', () => {
    expect(
      skillPublicationFeedbackKey(
        { enabled: false, global: false, groupIds: [] },
        { enabled: true, global: true, groupIds: [] },
      ),
    ).toBe('skills.publishedSuccess');
  });

  it('returns unpublishedSuccess when removing all endpoints', () => {
    expect(
      skillPublicationFeedbackKey(
        { enabled: true, global: true, groupIds: [] },
        { enabled: false, global: false, groupIds: [] },
      ),
    ).toBe('skills.unpublishedSuccess');
  });

  it('returns pausedSuccess and resumedSuccess when toggling enabled with endpoints retained', () => {
    expect(
      skillPublicationFeedbackKey(
        { enabled: true, global: true, groupIds: [] },
        { enabled: false, global: true, groupIds: [] },
      ),
    ).toBe('skills.pausedSuccess');
    expect(
      skillPublicationFeedbackKey(
        { enabled: false, global: true, groupIds: [] },
        { enabled: true, global: true, groupIds: [] },
      ),
    ).toBe('skills.resumedSuccess');
  });

  it('returns publicationSaved for scope or visibility updates on a published skill', () => {
    expect(
      skillPublicationFeedbackKey(
        { enabled: true, global: true, groupIds: [] },
        { enabled: true, global: true, groupIds: ['g1'] },
      ),
    ).toBe('skills.publicationSaved');
  });
});

describe('skillPublicationTone', () => {
  it('maps publication status labels to visual tones', () => {
    expect(skillPublicationTone('skills.published')).toBe('ok');
    expect(skillPublicationTone('skills.paused')).toBe('warn');
    expect(skillPublicationTone('skills.unpublished')).toBe('muted');
  });
});
