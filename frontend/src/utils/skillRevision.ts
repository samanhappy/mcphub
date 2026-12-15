import type { TFunction } from 'i18next';
import type { SkillRevision } from '../../../src/types/hostedSkill';

export const formatRevisionDate = (value: string | undefined, language: string) => {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? undefined
    : new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
};

export const revisionActorLabel = (t: TFunction, actor: SkillRevision['actor']) =>
  actor
    ? actor.keyName
      ? t('skills.revisionActorKey', { username: actor.username, key: actor.keyName })
      : actor.username
    : t('skills.revisionUnknownActor');
