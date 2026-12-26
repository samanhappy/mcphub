import type { Group } from '@/types';
import type {
  HostedSkill,
  SkillPublication,
  SkillPublicationUpdate,
  SkillsDeliveryMode,
  SkillVisibility,
} from '../../../src/types/hostedSkill';

export const skillDeliveryLabels = {
  native: 'groups.skillsDeliveryNative',
  tools: 'groups.skillsDeliveryTools',
  both: 'groups.skillsDeliveryBoth',
  off: 'groups.skillsDeliveryOff',
} satisfies Record<SkillsDeliveryMode, string>;

export function skillPublicationStatus(publication: SkillPublication, groups: Group[]) {
  const configured = publication.groupIds.length + Number(publication.global);
  const available =
    Number(publication.global) +
    groups.filter(
      (group) => group.skillsDelivery !== 'off' && publication.groupIds.includes(group.id),
    ).length;
  const label = !configured
    ? 'skills.unpublished'
    : !publication.enabled
      ? 'skills.paused'
      : available
        ? 'skills.published'
        : 'skills.noAvailableEndpoints';
  return { configured, available, label };
}

export function skillPublicationTone(label: string): 'ok' | 'warn' | 'muted' {
  if (label === 'skills.published') return 'ok';
  if (label === 'skills.paused') return 'warn';
  return 'muted';
}

export function skillPublicationFeedbackKey(
  before: Pick<SkillPublication, 'enabled' | 'global' | 'groupIds'>,
  after: Pick<SkillPublication, 'enabled' | 'global' | 'groupIds'>,
):
  | 'skills.publishedSuccess'
  | 'skills.unpublishedSuccess'
  | 'skills.pausedSuccess'
  | 'skills.resumedSuccess'
  | 'skills.publicationSaved' {
  const beforeConfigured = before.groupIds.length + Number(before.global);
  const afterConfigured = after.groupIds.length + Number(after.global);
  if (beforeConfigured === 0 && afterConfigured > 0 && after.enabled) {
    return 'skills.publishedSuccess';
  }
  if (beforeConfigured > 0 && afterConfigured === 0) {
    return 'skills.unpublishedSuccess';
  }
  if (before.enabled && !after.enabled && afterConfigured > 0) {
    return 'skills.pausedSuccess';
  }
  if (!before.enabled && after.enabled && afterConfigured > 0) {
    return 'skills.resumedSuccess';
  }
  return 'skills.publicationSaved';
}

export function buildSkillPublicationUpdate(options: {
  skill: Pick<HostedSkill, 'enabled' | 'global' | 'groupIds'>;
  destination: {
    global: boolean;
    groupIds: string[];
    visibility: SkillVisibility;
    sharedWithUsers: string[];
    sharedWithUserGroups: string[];
  };
  mutableGroupIds: ReadonlySet<string>;
  isAdmin: boolean;
  enabled: boolean;
  preserveEnabled?: boolean;
}): SkillPublicationUpdate {
  const { skill, destination, mutableGroupIds, isAdmin, enabled, preserveEnabled } = options;
  const groupIds = destination.groupIds.filter((id) => mutableGroupIds.has(id));
  const globalValue = isAdmin ? destination.global : skill.global;
  const hasVisibleTargets =
    globalValue ||
    groupIds.length > 0 ||
    skill.groupIds.some((id) => !mutableGroupIds.has(id));
  return {
    enabled: preserveEnabled ? enabled : enabled && hasVisibleTargets,
    global: globalValue,
    groupIds,
    visibility: destination.visibility,
    sharedWithUsers: destination.visibility === 'group' ? destination.sharedWithUsers : [],
    sharedWithUserGroups:
      destination.visibility === 'group' ? destination.sharedWithUserGroups : [],
  };
}
