import type { TFunction } from 'i18next';
import type { SkillFile, SkillRevision } from '../../../src/types/hostedSkill';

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

export type SkillFileChange = 'changed' | 'notCurrent';

type FileDigest = Pick<SkillFile, 'path' | 'digest'>;

/**
 * Compares the files of a viewed revision with the current version. Paths are arbitrary file
 * names such as `constructor`, so they are kept in a Map and never looked up on an object.
 */
export const compareRevisionFiles = (viewed: FileDigest[], current: FileDigest[]) => {
  const currentDigests = new Map(current.map(({ path, digest }) => [path, digest]));
  const changes = new Map<string, SkillFileChange>();
  for (const { path, digest } of viewed) {
    const currentDigest = currentDigests.get(path);
    if (currentDigest === undefined) changes.set(path, 'notCurrent');
    else if (currentDigest !== digest) changes.set(path, 'changed');
  }
  const viewedPaths = new Set(viewed.map(({ path }) => path));
  return {
    changes,
    /** Paths the current version has and the viewed revision does not. */
    added: current.map(({ path }) => path).filter((path) => !viewedPaths.has(path)),
  };
};

/**
 * Tracks overlapping requests so that only the latest one is applied. `start` supersedes every
 * earlier request and returns a check for whether this one is still wanted. `cancel` supersedes
 * them all, for when the result is no longer wanted at all.
 */
export const createLatestRequest = () => {
  let latest = 0;
  return {
    start: () => {
      const request = ++latest;
      return () => request === latest;
    },
    cancel: () => {
      latest += 1;
    },
  };
};
