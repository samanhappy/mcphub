import type { Group } from '@/types';
import type { SkillPublication, SkillsDeliveryMode } from '../../../src/types/hostedSkill';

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
