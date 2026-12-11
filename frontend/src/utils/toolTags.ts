import { normalizeTag, normalizeTags, SERVER_TAG_MAX_LENGTH, tagKey } from './serverTags';

export type AddToolTagResult =
  | { status: 'empty' }
  | { status: 'too_long'; tag: string }
  | { status: 'inherited'; tag: string }
  | { status: 'duplicate'; tag: string }
  | { status: 'added'; tags: string[]; skippedInherited: string[] };

/**
 * Parse single or comma-separated tag input for a tool, enforcing max length
 * and avoiding duplicates against both server-inherited tags and existing
 * tool-own tags.
 */
export const addToolTag = (
  currentToolTags: readonly string[],
  serverTags: readonly string[],
  rawInput: string,
): AddToolTagResult => {
  const parts = rawInput
    .split(',')
    .map((part) => normalizeTag(part))
    .filter(Boolean);
  if (parts.length === 0) {
    return { status: 'empty' };
  }

  const tooLong = parts.find((part) => part.length > SERVER_TAG_MAX_LENGTH);
  if (tooLong) {
    return { status: 'too_long', tag: tooLong };
  }

  const inheritedKeys = new Set(normalizeTags(serverTags).map((tag) => tagKey(tag)));
  const ownKeys = new Set(normalizeTags(currentToolTags).map((tag) => tagKey(tag)));
  const candidates = normalizeTags(parts);

  const skippedInherited: string[] = [];
  const toAdd: string[] = [];
  let duplicateTag: string | undefined;

  for (const candidate of candidates) {
    const key = tagKey(candidate);
    if (inheritedKeys.has(key)) {
      skippedInherited.push(candidate);
      continue;
    }
    if (ownKeys.has(key)) {
      duplicateTag ??= candidate;
      continue;
    }
    ownKeys.add(key);
    toAdd.push(candidate);
  }

  if (toAdd.length > 0) {
    return {
      status: 'added',
      tags: normalizeTags([...currentToolTags, ...toAdd]),
      skippedInherited,
    };
  }
  if (skippedInherited.length > 0) {
    return { status: 'inherited', tag: skippedInherited[0] };
  }
  if (duplicateTag) {
    return { status: 'duplicate', tag: duplicateTag };
  }
  return { status: 'empty' };
};

export const removeToolTag = (
  currentToolTags: readonly string[],
  tagToRemove: string,
): string[] => {
  const targetKey = tagKey(tagToRemove);
  return normalizeTags(currentToolTags).filter((tag) => tagKey(tag) !== targetKey);
};
