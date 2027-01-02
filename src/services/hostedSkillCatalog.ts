import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CORE_SCHEMA, load } from 'js-yaml';
import { getSettingsPath } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { getDataDir } from '../utils/dataDir.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { isHostedModeEnabled } from './hostedMode.js';
import { isReadOnlyPreview } from './requestContextService.js';
import {
  MAX_SKILL_PREVIEW_BYTES,
  type HostedSkill,
  type HostedSkillSource,
  type SkillEntry,
  type SkillPreview,
  type SkillPublication,
  type SkillRevision,
  type SkillRevisionActor,
  type SkillPublicationUpdate,
  type SkillVisibility,
  type SkippedSkillCode,
} from '../types/hostedSkill.js';

export const skillsAvailable = () => !isReplicaMode() && !isHostedModeEnabled();

export const MAX_SKILL_FILES = 512;
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;
const SKILL_URI_PREFIX = 'skill://mcphub/';
const skillIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const metadataFile = '.mcphub.json';
const skillMimeTypes: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.html': 'text/html',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.pdf': 'application/pdf',
};

type InputFile = { path: string; bytes: Buffer };
type RevisionInfo = Omit<SkillRevision, 'current' | 'fileCount' | 'size'>;
type Snapshot = {
  skill: HostedSkill;
  entries: Omit<SkillEntry, 'resources'>[];
  /** Missing on snapshots written before revisions existed. */
  revision?: RevisionInfo;
};

export class SkillInputError extends Error {
  constructor(
    message: string,
    readonly skipCode?: SkippedSkillCode,
  ) {
    super(message);
  }
}
export class SkillNameConflict extends Error {}
export class SkillVersionConflict extends Error {
  constructor(readonly currentVersion?: string) {
    super('The Skill changed since the expected version');
  }
}
export class SkillRevisionNotFound extends Error {}

/** Retained earlier revisions per Skill, in addition to the live one. */
export const MAX_SKILL_REVISIONS = 10;
const revisionsDirectory = '.revisions';
const revisionNumberPattern = /^[1-9][0-9]{0,8}$/;
const versionPattern = /^[0-9a-f]{64}$/;
export const isSkillVersion = (value: unknown): value is string =>
  typeof value === 'string' && versionPattern.test(value);

export interface SaveSkillOptions {
  /** Reject the write unless the live Skill has exactly this content `version`. */
  expectedVersion?: string;
  actor?: SkillRevisionActor;
}

const invalidPathPart = (part: string) =>
  !part || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part);

export function validateSkillPath(path: string): void {
  if (
    path.length > 1024 ||
    // eslint-disable-next-line no-control-regex -- Control characters cannot be Skill path segments.
    /[<>:"\\|?*\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(path) ||
    path.split('/').some(invalidPathPart) ||
    path.split('/', 1)[0].toLowerCase() === metadataFile
  ) {
    throw new SkillInputError('Invalid Skill file path');
  }
}

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

export const MAX_FRONTMATTER_BYTES = 64 * 1024;

/**
 * The YAML between a UTF-8 manifest's `---` fences, or undefined when there is none or it
 * exceeds the frontmatter limit. Every import path reads the block through this, so the limit
 * applies before any YAML is parsed.
 */
export const boundedFrontmatterYaml = (bytes: Buffer): string | undefined => {
  const yaml = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(
    bytes.toString('utf8'),
  )?.[1];
  return yaml && Buffer.byteLength(yaml) <= MAX_FRONTMATTER_BYTES ? yaml : undefined;
};

/** Only a repository root has no directory name to match. */
export const readFrontmatter = (
  bytes: Buffer,
  directory: string | null,
): SkillEntry['frontmatter'] => {
  if (!isUtf8(bytes))
    throw new SkillInputError('SKILL.md must be valid UTF-8', 'frontmatter_invalid');
  const yaml = boundedFrontmatterYaml(bytes);
  if (!yaml) {
    throw new SkillInputError(
      'SKILL.md needs YAML frontmatter of up to 64 KiB',
      'frontmatter_missing',
    );
  }
  let value: unknown;
  try {
    value = load(yaml, { schema: CORE_SCHEMA });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SkillInputError(
      isReadOnlyPreview()
        ? 'Invalid SKILL.md frontmatter'
        : `Invalid SKILL.md frontmatter: ${message}`,
      'frontmatter_invalid',
    );
  }
  let frontmatter: SkillEntry['frontmatter'];
  try {
    const seen = new Set<object>();
    frontmatter = JSON.parse(
      JSON.stringify(value, (_, field: unknown) => {
        if (typeof field === 'number' && !Number.isFinite(field)) throw new Error();
        if (field && typeof field === 'object') {
          if (seen.has(field)) throw new Error();
          seen.add(field);
        }
        return field;
      }),
    );
    if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter))
      throw new Error();
  } catch {
    throw new SkillInputError('Invalid SKILL.md frontmatter', 'frontmatter_invalid');
  }
  const { name, description } = frontmatter;
  if (
    typeof name !== 'string' ||
    name.length > 64 ||
    !skillNamePattern.test(name) ||
    invalidPathPart(name)
  ) {
    throw new SkillInputError('Invalid SKILL.md name', 'name_invalid');
  }
  if (directory !== null && name !== directory) {
    throw new SkillInputError(
      isReadOnlyPreview()
        ? 'SKILL.md name does not match its directory'
        : 'Invalid SKILL.md frontmatter or name does not match its directory',
      'name_mismatch',
    );
  }
  if (typeof description !== 'string' || !description.trim() || description.length > 1024) {
    throw new SkillInputError('Invalid SKILL.md description', 'description_invalid');
  }
  return frontmatter;
};

const isSkillVisibility = (value: unknown): value is SkillVisibility =>
  value === 'private' || value === 'group' || value === 'public';

const normalizeShareList = (values: unknown): string[] | undefined => {
  if (!Array.isArray(values)) return undefined;
  const normalized = [
    ...new Set(
      values
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
  return normalized.length > 0 ? normalized : undefined;
};

const normalizeSkillAccess = (skill: HostedSkill): HostedSkill => {
  const owner = typeof skill.owner === 'string' && skill.owner.trim() ? skill.owner.trim() : 'admin';
  const visibility: SkillVisibility = isSkillVisibility(skill.visibility)
    ? skill.visibility
    : 'private';
  const sharedWithUsers =
    visibility === 'group' ? normalizeShareList(skill.sharedWithUsers) : undefined;
  const sharedWithUserGroups =
    visibility === 'group' ? normalizeShareList(skill.sharedWithUserGroups) : undefined;
  skill.owner = owner;
  skill.visibility = visibility;
  if (sharedWithUsers) skill.sharedWithUsers = sharedWithUsers;
  else delete skill.sharedWithUsers;
  if (sharedWithUserGroups) skill.sharedWithUserGroups = sharedWithUserGroups;
  else delete skill.sharedWithUserGroups;
  return skill;
};

export function validateSkillFiles(files: { path: string }[]) {
  const paths = new Set(files.map(({ path }) => path));
  for (const { path } of files) {
    validateSkillPath(path);
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      if (paths.has(path.slice(0, slash)))
        throw new SkillInputError('Conflicting Skill file paths');
    }
  }
  if (!paths.has('SKILL.md') || paths.size !== files.length) {
    throw new SkillInputError('A Skill requires SKILL.md and unique file paths');
  }
}

export function buildSkillSnapshot(
  directory: string,
  source: HostedSkillSource,
  files: InputFile[],
  id: string = randomUUID(),
  owner = 'admin',
): Snapshot & { contents: Buffer[] } {
  if (
    files.length > MAX_SKILL_FILES ||
    files.reduce((sum, file) => sum + file.bytes.length, 0) > MAX_SKILL_BYTES
  ) {
    throw new SkillInputError('A Skill may contain at most 512 files and 16 MiB');
  }
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  validateSkillFiles(sorted);
  const manifest = sorted.find(({ path }) => path === 'SKILL.md')!;
  const frontmatter = readFrontmatter(manifest.bytes, directory);
  const root = `${SKILL_URI_PREFIX}${id}/${frontmatter.name}/`;
  const metadata = sorted.map(({ path, bytes }) => ({
    path,
    uri: root + path.split('/').map(encodeURIComponent).join('/'),
    digest: `sha256:${sha256(bytes)}`,
    size: bytes.length,
  }));
  const entries = sorted.flatMap(({ path, bytes }, index) => {
    if (path !== 'SKILL.md' && !path.endsWith('/SKILL.md')) return [];
    const prefix = path.slice(0, -'SKILL.md'.length);
    return [
      {
        uri: metadata[index].uri,
        frontmatter: prefix
          ? readFrontmatter(bytes, prefix.slice(0, -1).split('/').slice(-1)[0])
          : frontmatter,
      },
    ];
  });
  return {
    skill: {
      id,
      name: frontmatter.name,
      description: frontmatter.description,
      owner: owner.trim() || 'admin',
      visibility: 'private',
      source,
      enabled: true,
      global: false,
      groupIds: [],
      version: sha256(JSON.stringify(metadata.map(({ path, digest }) => [path, digest]))),
      files: metadata,
    },
    entries,
    contents: sorted.map(({ bytes }) => bytes),
  };
}

const storePath = () => resolve(getDataDir(), 'skills');

function containedPath(root: string, path: string): string {
  const file = resolve(root, path);
  if (!file.startsWith(root + sep)) throw new SkillInputError('Invalid Skill storage path');
  return file;
}

const fileStat = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false });
const storageEntries = (root: string) => {
  if (!fileStat(root)?.isDirectory()) return [];
  return fs.readdirSync(root);
};

function readRegularFile(path: string, limit: number): Buffer | undefined {
  if (!fileStat(path)?.isFile()) return;
  try {
    const flag = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(path, flag);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > limit) return;
      const bytes = Buffer.alloc(stat.size);
      if (fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length) return bytes;
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ELOOP') throw error;
  }
}

function readMetadataAt(directory: string): Snapshot | undefined {
  if (!fileStat(directory)?.isDirectory()) return;
  const bytes = readRegularFile(join(directory, metadataFile), 8 * MAX_SKILL_BYTES);
  if (!bytes) return;
  const snapshot: Snapshot = JSON.parse(bytes.toString('utf8'));
  if (skillNamePattern.test(snapshot?.skill?.name) && skillIdPattern.test(snapshot.skill.id)) {
    normalizeSkillAccess(snapshot.skill);
    return snapshot;
  }
}

function readMetadata(root: string, name: string): Snapshot | undefined {
  if (!skillNamePattern.test(name)) return;
  const snapshot = readMetadataAt(containedPath(root, name));
  if (snapshot?.skill.name === name) return snapshot;
}

function writeMetadata(directory: string, snapshot: Snapshot) {
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, join(directory, metadataFile));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

const backupPrefix = '.backup-';
// Directories we generate for retired backups and deleted Skills. They are never restored,
// only removed, and nothing else in the catalog root is touched.
const discardedPattern =
  /^\.(?:retired|deleted)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function removeDiscarded(path: string) {
  try {
    fs.rmSync(path, { recursive: true });
  } catch (error) {
    logger.warn(`Could not remove discarded Skill directory ${path}: ${error}`);
  }
}

/**
 * Moves a committed backup out of the recovery namespace, then removes it. Once renamed, a
 * failed removal can no longer bring the old snapshot back. Returns false when the backup is
 * still recoverable because the rename failed.
 */
function retireBackup(root: string, backup: string): boolean {
  const retired = containedPath(root, `.retired-${randomUUID()}`);
  try {
    fs.renameSync(backup, retired);
  } catch (error) {
    logger.warn(`Could not retire Skill backup ${backup}: ${error}`);
    return false;
  }
  removeDiscarded(retired);
  return true;
}

const revisionRoot = (root: string, id: string) => {
  if (!skillIdPattern.test(id)) throw new SkillInputError('Invalid Skill id');
  return containedPath(root, `${revisionsDirectory}/${id}`);
};

/** Retained revision numbers of a Skill, oldest first. */
function retainedRevisions(root: string, id: string): number[] {
  return storageEntries(revisionRoot(root, id))
    .filter((entry) => revisionNumberPattern.test(entry))
    .map(Number)
    .sort((a, b) => a - b);
}

/** The live snapshot's revision number; snapshots from before revisions get the next free one. */
function liveRevisionNumber(root: string, live: Snapshot): number {
  return live.revision?.revision ?? Math.max(0, ...retainedRevisions(root, live.skill.id)) + 1;
}

const discard = (root: string, path: string) => {
  const discarded = containedPath(root, `.retired-${randomUUID()}`);
  fs.renameSync(path, discarded);
  removeDiscarded(discarded);
};

function pruneRevisions(root: string, id: string) {
  const retained = retainedRevisions(root, id);
  for (const revision of retained.slice(0, Math.max(0, retained.length - MAX_SKILL_REVISIONS))) {
    try {
      discard(root, containedPath(revisionRoot(root, id), String(revision)));
    } catch (error) {
      logger.warn(`Could not prune revision ${revision} of Skill ${id}: ${error}`);
    }
  }
}

/**
 * Moves a committed backup into the Skill's revision history instead of deleting it. Falls back
 * to retiring it (the behavior before revisions) when it cannot be archived. Returns false when
 * the backup is still recoverable.
 */
function archiveBackup(root: string, backup: string, id: string, revision: number): boolean {
  try {
    const directory = revisionRoot(root, id);
    const target = containedPath(directory, String(revision));
    if (!fileStat(target)) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.renameSync(backup, target);
      pruneRevisions(root, id);
      return true;
    }
    logger.warn(`Skill ${id} already has a revision ${revision}; retiring the backup instead`);
  } catch (error) {
    logger.warn(`Could not archive Skill backup ${backup}: ${error}`);
  }
  return retireBackup(root, backup);
}

function recoverReplacements(root: string) {
  for (const entry of storageEntries(root)) {
    if (discardedPattern.test(entry)) {
      const discarded = containedPath(root, entry);
      if (fileStat(discarded)?.isDirectory()) removeDiscarded(discarded);
      continue;
    }
    if (!entry.startsWith(backupPrefix)) continue;
    const name = entry.slice(backupPrefix.length);
    if (!skillNamePattern.test(name)) continue;
    const backup = containedPath(root, entry);
    if (!fileStat(backup)?.isDirectory()) continue;
    const target = containedPath(root, name);
    if (!fileStat(target)) {
      fs.renameSync(backup, target);
      continue;
    }
    const live = readMetadata(root, name);
    if (!live) continue;
    // The replacement committed before the backup was archived: archive it now. A backup with
    // the live version is the damaged copy a repair replaced under the same revision number,
    // and is not a revision of its own.
    const previous = readMetadataAt(backup);
    if (previous?.skill.id === live.skill.id && previous.skill.version !== live.skill.version) {
      const revision =
        previous.revision?.revision ?? Math.max(0, ...retainedRevisions(root, live.skill.id)) + 1;
      archiveBackup(root, backup, live.skill.id, revision);
    } else {
      retireBackup(root, backup);
    }
  }
}

function writeSnapshot(
  root: string,
  { contents, ...snapshot }: Snapshot & { contents: Buffer[] },
  replace = false,
  archiveAs?: number,
) {
  const { name, files } = snapshot.skill;
  if (!skillNamePattern.test(name)) throw new SkillInputError('Invalid Skill name');
  const target = containedPath(root, name);
  if (fileStat(target) && !replace) {
    throw new SkillNameConflict('A Skill with this name already exists.');
  }

  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fileStat(root)?.isDirectory()) throw new Error('Invalid Skill storage directory');
  const staged = fs.mkdtempSync(join(root, '.import-'));
  try {
    for (const [index, { path }] of files.entries()) {
      validateSkillPath(path);
      const file = containedPath(staged, path);
      try {
        fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, contents[index], { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (
          ['EEXIST', 'EISDIR', 'ENOTDIR', 'ENAMETOOLONG'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        ) {
          throw new SkillInputError('Conflicting or unsupported Skill file paths');
        }
        throw error;
      }
    }
    writeMetadata(staged, snapshot);

    if (replace) {
      const backup = containedPath(root, `${backupPrefix}${name}`);
      fs.renameSync(target, backup);
      try {
        fs.renameSync(staged, target);
      } catch (error) {
        fs.renameSync(backup, target);
        throw error;
      }
      if (archiveAs === undefined) retireBackup(root, backup);
      else archiveBackup(root, backup, snapshot.skill.id, archiveAs);
    } else {
      fs.renameSync(staged, target);
    }
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}

const legacyRoots = (root: string) =>
  new Set([root, resolve(`${getSettingsPath({ createDirectory: false })}.skills`)]);
const legacySnapshot = (entry: string) =>
  entry.endsWith('.json') && skillIdPattern.test(entry.slice(0, -5));
type LegacySnapshot = Snapshot & { contents: string[] };

/** Check the same files and frontmatter for both preview and migration, without touching storage. */
function buildLegacySnapshot(legacy: LegacySnapshot, entry: string) {
  return buildSkillSnapshot(
    legacy.skill.name,
    legacy.skill.source,
    legacy.skill.files.map(({ path }, index) => ({
      path,
      bytes: Buffer.from(legacy.contents[index], 'base64'),
    })),
    entry.slice(0, -5),
  );
}

/** Preview must not recover backups, migrate legacy snapshots or clean up discarded files. */
export function installedSkillNames(): Set<string> {
  const root = storePath();
  const names = new Set<string>();
  for (const entry of storageEntries(root)) {
    if (entry.startsWith(backupPrefix)) {
      const name = entry.slice(backupPrefix.length);
      if (readMetadataAt(containedPath(root, entry))?.skill.name === name) names.add(name);
    } else if (readMetadata(root, entry)) names.add(entry);
  }
  for (const directory of legacyRoots(root)) {
    for (const entry of storageEntries(directory).filter(legacySnapshot)) {
      const bytes = readRegularFile(containedPath(directory, entry), 64 * MAX_SKILL_BYTES);
      if (!bytes) continue;
      try {
        const legacy: LegacySnapshot = JSON.parse(bytes.toString('utf8'));
        if (
          typeof legacy?.skill?.name !== 'string' ||
          !Array.isArray(legacy.skill.files) ||
          !Array.isArray(legacy.contents) ||
          legacy.skill.files.some(
            (file, i) => typeof file?.path !== 'string' || typeof legacy.contents[i] !== 'string',
          )
        ) {
          continue;
        }
        names.add(buildLegacySnapshot(legacy, entry).skill.name);
      } catch (error) {
        // Neither a truncated snapshot nor an invalid Skill can reserve a name.
        if (!(error instanceof SyntaxError || error instanceof SkillInputError)) throw error;
      }
    }
  }
  return names;
}

function prepareStore(): string {
  const root = storePath();
  recoverReplacements(root);
  for (const legacyRoot of legacyRoots(root)) {
    for (const entry of storageEntries(legacyRoot).sort()) {
      if (!legacySnapshot(entry)) continue;
      const path = containedPath(legacyRoot, entry);
      const bytes = readRegularFile(path, 64 * MAX_SKILL_BYTES);
      if (!bytes) continue;
      const legacy: LegacySnapshot = JSON.parse(bytes.toString('utf8'));
      try {
        const snapshot = buildLegacySnapshot(legacy, entry);
        const { enabled, global, groupIds, owner, visibility, sharedWithUsers, sharedWithUserGroups } =
          legacy.skill;
        Object.assign(snapshot.skill, {
          enabled,
          global,
          groupIds,
          ...(owner !== undefined ? { owner } : {}),
          ...(visibility !== undefined ? { visibility } : {}),
          ...(sharedWithUsers !== undefined ? { sharedWithUsers } : {}),
          ...(sharedWithUserGroups !== undefined ? { sharedWithUserGroups } : {}),
        });
        normalizeSkillAccess(snapshot.skill);
        const current = readMetadata(root, snapshot.skill.name);
        const metadata = { skill: snapshot.skill, entries: snapshot.entries };
        if (JSON.stringify(current) !== JSON.stringify(metadata)) {
          writeSnapshot(root, snapshot);
        }
        fs.unlinkSync(path);
      } catch (error) {
        if (!(error instanceof SkillNameConflict || error instanceof SkillInputError)) throw error;
        // Keep conflicting preview snapshots available for manual recovery.
        const archive = containedPath(legacyRoot, `${entry}.${randomUUID()}.conflict`);
        fs.renameSync(path, archive);
        logger.warn(`Could not migrate Skill snapshot ${entry}. Retained as ${archive}`);
      }
    }
  }
  return root;
}

function* storedSnapshots(root: string) {
  for (const name of storageEntries(root)) {
    const snapshot = readMetadata(root, name);
    if (snapshot) yield snapshot;
  }
}

function readSnapshot(root: string, id: string): Snapshot | undefined {
  if (!skillIdPattern.test(id)) return;
  for (const snapshot of storedSnapshots(root)) {
    if (snapshot.skill.id === id) return snapshot;
  }
}

export function readSkillSnapshotByName(name: string): Snapshot | undefined {
  return readMetadata(prepareStore(), name);
}

export function readSkillSnapshotById(id: string): Snapshot | undefined {
  return readSnapshot(prepareStore(), id);
}

export function readSkillPreview(
  id: string,
  path: string,
  revision?: number,
): SkillPreview | undefined {
  validateSkillPath(path);
  const root = prepareStore();
  const retained = revision === undefined ? undefined : readRetainedRevision(root, id, revision);
  if (revision !== undefined && !retained) return;
  const snapshot = retained?.snapshot ?? readSnapshot(root, id);
  const file = snapshot?.skill.files.find((entry) => entry.path === path);
  if (!snapshot || !file) return;
  if (file.size > MAX_SKILL_PREVIEW_BYTES) return { kind: 'too-large' };
  const content = readSkillFile(snapshot, file.uri, retained?.directory);
  if (!content) return;
  if ('text' in content) return { kind: 'text', text: content.text };
  if (content.mimeType === 'image/png' || content.mimeType === 'image/jpeg') {
    return { kind: 'image', mimeType: content.mimeType, base64: content.blob };
  }
  return { kind: 'binary' };
}

export function listSkillSnapshots<T>(project: (snapshot: Snapshot) => T): T[] {
  return Array.from(storedSnapshots(prepareStore()), project);
}

const isSameSource = (current: HostedSkillSource, incoming: HostedSkillSource): boolean =>
  current.type !== 'directory' &&
  incoming.type === current.type &&
  incoming.url === current.url;

const isRemoteSource = (
  source: HostedSkillSource,
): source is Extract<HostedSkillSource, { type: 'github' | 'skills-sh' }> =>
  source.type === 'github' || source.type === 'skills-sh';

const revisionInfo = (
  revision: number,
  version: string,
  actor?: SkillRevisionActor,
  restoredFrom?: number,
): RevisionInfo => ({
  revision,
  version,
  createdAt: new Date().toISOString(),
  ...(actor ? { actor } : {}),
  ...(restoredFrom !== undefined ? { restoredFrom } : {}),
});

/**
 * Replaces the live snapshot of `existing` with `files`. The previous snapshot becomes a retained
 * revision. Identical content writes no revision: it only records a refreshed source, and
 * rewrites the live files when they no longer match their digests.
 */
function replaceSkillSnapshot(
  root: string,
  existing: Snapshot,
  source: HostedSkillSource,
  files: InputFile[],
  options: SaveSkillOptions & { restoredFrom?: number },
): { skill: HostedSkill; replaced: true; revisionCreated: boolean } {
  const replacement = buildSkillSnapshot(
    existing.skill.name,
    source,
    files,
    existing.skill.id,
    existing.skill.owner,
  );
  const version = replacement.skill.version;
  if (isRemoteSource(source) && source !== existing.skill.source) {
    replacement.skill.source = { ...source, baseVersion: version };
  }
  replacement.skill = {
    ...existing.skill,
    source: replacement.skill.source,
    description: replacement.skill.description,
    files: replacement.skill.files,
    version,
  };
  if (version === existing.skill.version) {
    const live = containedPath(root, existing.skill.name);
    if (!readSnapshotFiles(live, existing)) {
      // The stored version matches, but a live file is missing or altered and reads reject it.
      // Write the validated input again under the same revision; the damaged copy is discarded.
      replacement.revision = existing.revision;
      writeSnapshot(root, replacement, true);
      logger.warn(`Repaired damaged files of Skill ${existing.skill.id} from identical content`);
    } else if (!isDeepStrictEqual(replacement.skill.source, existing.skill.source)) {
      writeMetadata(live, { ...existing, skill: replacement.skill });
    }
    return { skill: replacement.skill, replaced: true, revisionCreated: false };
  }
  const previous = liveRevisionNumber(root, existing);
  replacement.revision = revisionInfo(previous + 1, version, options.actor, options.restoredFrom);
  writeSnapshot(root, replacement, true, previous);
  return { skill: replacement.skill, replaced: true, revisionCreated: true };
}

const checkExpectedVersion = (existing: Snapshot | undefined, expected?: string) => {
  if (expected !== undefined && existing?.skill.version !== expected) {
    throw new SkillVersionConflict(existing?.skill.version);
  }
};

export function saveSkillSnapshot(
  snapshot: Snapshot & { contents: Buffer[] },
  canReplace?: (skill: HostedSkill) => boolean,
  options: SaveSkillOptions = {},
): { skill: HostedSkill; replaced: boolean; revisionCreated: boolean } {
  const root = prepareStore();
  const existing = readMetadata(root, snapshot.skill.name);
  if (existing) {
    if (!canReplace?.(existing.skill)) {
      throw new SkillNameConflict('A Skill with this name already exists.');
    }
    checkExpectedVersion(existing, options.expectedVersion);
    // A refresh from the same remote records the newly fetched commit. Any other import keeps
    // the Skill's original source.
    const source = isSameSource(existing.skill.source, snapshot.skill.source)
      ? snapshot.skill.source
      : existing.skill.source;
    return replaceSkillSnapshot(
      root,
      existing,
      source,
      snapshot.skill.files.map((file, index) => ({ path: file.path, bytes: snapshot.contents[index] })),
      options,
    );
  }
  checkExpectedVersion(undefined, options.expectedVersion);
  if (isRemoteSource(snapshot.skill.source)) {
    snapshot.skill.source = { ...snapshot.skill.source, baseVersion: snapshot.skill.version };
  }
  snapshot.revision = revisionInfo(1, snapshot.skill.version, options.actor);
  writeSnapshot(root, snapshot);
  return { skill: snapshot.skill, replaced: false, revisionCreated: true };
}

/** Read the current files only if they still match the authorized catalog snapshot. */
export function readPublishedSkillFiles(snapshot: Snapshot): InputFile[] | undefined {
  const directory = containedPath(storePath(), snapshot.skill.name);
  if (!fileStat(directory)?.isDirectory()) return;
  return readSnapshotFiles(directory, snapshot);
}

/** Reads and verifies every file of a stored snapshot directory. */
function readSnapshotFiles(directory: string, snapshot: Snapshot): InputFile[] | undefined {
  const files: InputFile[] = [];
  for (const { path, size, digest } of snapshot.skill.files) {
    validateSkillPath(path);
    let parent = directory;
    const parts = path.split('/');
    const filename = parts.pop()!;
    for (const part of parts) {
      parent = containedPath(parent, part);
      if (!fileStat(parent)?.isDirectory()) return;
    }
    const bytes = readRegularFile(containedPath(parent, filename), Math.min(size, MAX_SKILL_BYTES));
    if (!bytes || bytes.length !== size || `sha256:${sha256(bytes)}` !== digest) return;
    files.push({ path, bytes });
  }
  return files;
}

const describeRevision = (snapshot: Snapshot, revision: number, current: boolean): SkillRevision => ({
  ...(snapshot.revision ?? {}),
  revision,
  version: snapshot.skill.version,
  current,
  fileCount: snapshot.skill.files.length,
  size: snapshot.skill.files.reduce((sum, file) => sum + file.size, 0),
});

/** The live revision followed by the retained ones, newest first. */
export function listSkillRevisions(id: string): SkillRevision[] | undefined {
  const root = prepareStore();
  const live = readSnapshot(root, id);
  if (!live) return;
  const revisions = [describeRevision(live, liveRevisionNumber(root, live), true)];
  for (const revision of retainedRevisions(root, id).reverse()) {
    const snapshot = readMetadataAt(containedPath(revisionRoot(root, id), String(revision)));
    if (snapshot?.skill.id === id) revisions.push(describeRevision(snapshot, revision, false));
  }
  return revisions;
}

/** A retained revision of the live Skill `id`, or undefined when there is none. */
function readRetainedRevision(
  root: string,
  id: string,
  revision: number,
): { snapshot: Snapshot; directory: string } | undefined {
  if (!Number.isSafeInteger(revision) || !revisionNumberPattern.test(String(revision))) return;
  const live = readSnapshot(root, id);
  if (!live) return;
  const directory = containedPath(revisionRoot(root, id), String(revision));
  const snapshot = readMetadataAt(directory);
  if (snapshot?.skill.id !== id || snapshot.skill.name !== live.skill.name) return;
  return { snapshot, directory };
}

/** A retained revision's description and file list, for previewing it before a restore. */
export function readSkillRevision(
  id: string,
  revision: number,
): (SkillRevision & Pick<HostedSkill, 'description' | 'files'>) | undefined {
  const retained = readRetainedRevision(prepareStore(), id, revision);
  if (!retained) return;
  const { skill } = retained.snapshot;
  return {
    ...describeRevision(retained.snapshot, revision, false),
    description: skill.description,
    files: skill.files,
  };
}

/**
 * Makes a retained revision live again by writing its files as a new revision, so manifests and
 * reads always serve exactly one current snapshot. Publication and source stay as they are.
 */
export function restoreSkillRevision(
  id: string,
  revision: number,
  options: SaveSkillOptions = {},
): { skill: HostedSkill; revisionCreated: boolean } | undefined {
  const root = prepareStore();
  const live = readSnapshot(root, id);
  if (!live) return;
  checkExpectedVersion(live, options.expectedVersion);
  const retained = readRetainedRevision(root, id, revision);
  if (!retained) throw new SkillRevisionNotFound('Skill revision not found');
  const { snapshot: stored, directory } = retained;
  const files = readSnapshotFiles(directory, stored);
  if (!files) throw new Error(`Revision ${revision} of Skill ${id} is damaged`);
  const { skill, revisionCreated } = replaceSkillSnapshot(root, live, live.skill.source, files, {
    ...options,
    restoredFrom: revision,
  });
  return { skill, revisionCreated };
}

const publishedTargets = (skill: SkillPublication): string[] =>
  skill.enabled ? [...new Set([...skill.groupIds, ...(skill.global ? ['/mcp'] : [])])].sort() : [];

export function updateSkillPublication(
  id: string,
  publication: SkillPublicationUpdate,
): { skill: HostedSkill; publicationChanged: boolean } | undefined {
  const root = prepareStore();
  const snapshot = readSnapshot(root, id);
  if (!snapshot) return;
  const nextVisibility: SkillVisibility = publication.visibility ?? snapshot.skill.visibility;
  const nextSharedUsers =
    nextVisibility === 'group'
      ? publication.sharedWithUsers !== undefined
        ? normalizeShareList(publication.sharedWithUsers)
        : snapshot.skill.sharedWithUsers
      : undefined;
  const nextSharedUserGroups =
    nextVisibility === 'group'
      ? publication.sharedWithUserGroups !== undefined
        ? normalizeShareList(publication.sharedWithUserGroups)
        : snapshot.skill.sharedWithUserGroups
      : undefined;
  const targetsChanged = !isDeepStrictEqual(
    publishedTargets(snapshot.skill),
    publishedTargets(publication),
  );
  const accessChanged =
    (snapshot.skill.enabled || publication.enabled) &&
    (snapshot.skill.visibility !== nextVisibility ||
      !isDeepStrictEqual(snapshot.skill.sharedWithUsers ?? [], nextSharedUsers ?? []) ||
      !isDeepStrictEqual(snapshot.skill.sharedWithUserGroups ?? [], nextSharedUserGroups ?? []));
  const publicationChanged = targetsChanged || accessChanged;
  snapshot.skill.enabled = publication.enabled;
  snapshot.skill.global = publication.global;
  snapshot.skill.groupIds = publication.groupIds;
  snapshot.skill.visibility = nextVisibility;
  if (nextSharedUsers) snapshot.skill.sharedWithUsers = nextSharedUsers;
  else delete snapshot.skill.sharedWithUsers;
  if (nextSharedUserGroups) snapshot.skill.sharedWithUserGroups = nextSharedUserGroups;
  else delete snapshot.skill.sharedWithUserGroups;
  writeMetadata(containedPath(root, snapshot.skill.name), snapshot);
  return { skill: snapshot.skill, publicationChanged };
}

export function updateGroupSkillLinks(
  groupId: string,
  add: Set<string>,
  remove: Set<string>,
  onPublicationChanged: () => void,
  canSelect?: (skill: HostedSkill) => boolean,
): HostedSkill[] {
  const root = prepareStore();
  const affected = Array.from(storedSnapshots(root)).filter(
    ({ skill }) => (add.has(skill.id) || remove.has(skill.id)) && (!canSelect || canSelect(skill)),
  );
  if (affected.length !== add.size + remove.size) throw new SkillInputError('Unknown Skill');

  let publicationChanged = false;
  try {
    for (const snapshot of affected) {
      const { skill } = snapshot;
      const linked = skill.groupIds.includes(groupId);
      const shouldLink = add.has(skill.id);
      if (linked === shouldLink) continue;
      skill.groupIds = shouldLink
        ? [...skill.groupIds, groupId]
        : skill.groupIds.filter((id) => id !== groupId);
      writeMetadata(containedPath(root, skill.name), snapshot);
      publicationChanged ||= skill.enabled;
    }
  } finally {
    if (publicationChanged) onPublicationChanged();
  }
  return affected.map(({ skill }) => skill);
}

export function removeUserFromSkillShares(username: string): boolean {
  if (!skillsAvailable()) return false;
  const root = prepareStore();
  let publicationChanged = false;
  for (const snapshot of storedSnapshots(root)) {
    const shared = snapshot.skill.sharedWithUsers;
    if (!shared?.includes(username)) continue;
    const remaining = shared.filter((name) => name !== username);
    if (remaining.length > 0) snapshot.skill.sharedWithUsers = remaining;
    else delete snapshot.skill.sharedWithUsers;
    writeMetadata(containedPath(root, snapshot.skill.name), snapshot);
    publicationChanged ||= publishedTargets(snapshot.skill).length > 0;
  }
  return publicationChanged;
}

export function isUsernameReferencedBySkills(username: string): boolean {
  if (!skillsAvailable()) return false;
  const root = prepareStore();
  for (const { skill } of storedSnapshots(root)) {
    if (skill.owner === username || skill.sharedWithUsers?.includes(username) === true) {
      return true;
    }
  }
  return false;
}

export function removeSkill(id: string): { wasPublished: boolean } | undefined {
  const root = prepareStore();
  const snapshot = readSnapshot(root, id);
  if (!snapshot) return;
  const directory = containedPath(root, snapshot.skill.name);
  // A backup left behind by a replacement would be restored once the live directory is gone.
  const backup = containedPath(root, `${backupPrefix}${snapshot.skill.name}`);
  if (fileStat(backup) && !retireBackup(root, backup)) {
    throw new Error('Cannot delete the Skill while its previous snapshot is still recoverable');
  }
  const removed = containedPath(root, `.deleted-${randomUUID()}`);
  fs.renameSync(directory, removed);
  removeDiscarded(removed);
  // The history goes with the Skill. The live snapshot is gone either way, so a failure here
  // only leaves unreachable revisions behind. It must not fail the request: the caller has
  // recorded the deletion, and an error would roll that record back.
  try {
    const history = revisionRoot(root, snapshot.skill.id);
    if (fileStat(history)) {
      const deletedHistory = containedPath(root, `.deleted-${randomUUID()}`);
      fs.renameSync(history, deletedHistory);
      removeDiscarded(deletedHistory);
    }
    const revisionsRoot = containedPath(root, revisionsDirectory);
    if (fileStat(revisionsRoot)?.isDirectory() && storageEntries(revisionsRoot).length === 0) {
      fs.rmSync(revisionsRoot, { recursive: true, force: true });
    }
  } catch (error) {
    logger.warn(`Could not remove the revisions of Skill ${snapshot.skill.id}: ${error}`);
  }
  return { wasPublished: publishedTargets(snapshot.skill).length > 0 };
}

function getHostedSkillId(uri: string): string | undefined {
  if (!uri.startsWith(SKILL_URI_PREFIX)) return;
  const end = uri.indexOf('/', SKILL_URI_PREFIX.length);
  if (end === -1) return;
  const id = uri.slice(SKILL_URI_PREFIX.length, end);
  return skillIdPattern.test(id) ? id : undefined;
}

export const isHostedSkillUri = (uri: string): boolean => getHostedSkillId(uri) !== undefined;

export function findSkillSnapshot(uri: string): Snapshot | undefined {
  const id = getHostedSkillId(uri);
  if (!id) return;
  const name = uri.slice(SKILL_URI_PREFIX.length + id.length + 1).split('/', 1)[0];
  const snapshot = readMetadata(prepareStore(), name);
  if (snapshot?.skill.id === id) return snapshot;
}

export function describeSkillEntry(
  snapshot: Snapshot,
  entry: Snapshot['entries'][number],
): SkillEntry {
  const prefix = entry.uri.slice(0, -'SKILL.md'.length);
  return {
    ...entry,
    resources: snapshot.skill.files
      .filter(({ uri }) => uri.startsWith(prefix))
      .map(({ uri, size, digest }) => ({ uri, size, digest })),
  };
}

export function listSkillDirectory(
  snapshot: Snapshot,
  uri: string,
): Array<{ uri: string; name: string; mimeType?: string }> | undefined {
  if (uri.endsWith('/')) return;
  const rootUri = `${SKILL_URI_PREFIX}${snapshot.skill.id}/${snapshot.skill.name}`;
  if (uri !== rootUri && !uri.startsWith(`${rootUri}/`)) return;
  if (snapshot.skill.files.some((file) => file.uri === uri)) return;

  const prefix = `${uri}/`;
  const matching = snapshot.skill.files.filter((file) => file.uri.startsWith(prefix));
  if (matching.length === 0) return;

  let directory = containedPath(storePath(), snapshot.skill.name);
  if (!fileStat(directory)?.isDirectory()) return;
  if (uri !== rootUri) {
    const relEncoded = uri.slice(rootUri.length + 1);
    let relSegments: string[];
    try {
      relSegments = relEncoded.split('/').map(decodeURIComponent);
    } catch {
      return;
    }
    for (const part of relSegments) {
      directory = containedPath(directory, part);
      if (!fileStat(directory)?.isDirectory()) return;
    }
  }

  const children = new Map<string, { uri: string; name: string; mimeType?: string }>();
  for (const file of matching) {
    const rest = file.uri.slice(prefix.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx !== -1) {
      const encodedSegment = rest.slice(0, slashIdx);
      const childUri = `${prefix}${encodedSegment}`;
      if (!children.has(childUri)) {
        const childName = decodeURIComponent(encodedSegment);
        if (!fileStat(containedPath(directory, childName))?.isDirectory()) continue;
        children.set(childUri, {
          uri: childUri,
          name: childName,
          mimeType: 'inode/directory',
        });
      }
    } else {
      const childName = decodeURIComponent(rest);
      if (!fileStat(containedPath(directory, childName))?.isFile()) continue;
      const mimeType = skillMimeTypes[extname(file.path).toLowerCase()];
      children.set(file.uri, {
        uri: file.uri,
        name: childName,
        ...(mimeType ? { mimeType } : {}),
      });
    }
  }

  return Array.from(children.values()).sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
}

export function readSkillFile(snapshot: Snapshot, uri: string, base?: string) {
  const file = snapshot.skill.files.find((file) => file.uri === uri);
  if (!file) return;
  const { path, size, digest } = file;
  validateSkillPath(path);
  let directory = base ?? containedPath(storePath(), snapshot.skill.name);
  if (!fileStat(directory)?.isDirectory()) return;
  const parts = path.split('/');
  const filename = parts.pop()!;
  for (const part of parts) {
    directory = containedPath(directory, part);
    if (!fileStat(directory)?.isDirectory()) return;
  }
  const bytes = readRegularFile(
    containedPath(directory, filename),
    Math.min(size, MAX_SKILL_BYTES),
  );
  if (!bytes || bytes.length !== size || `sha256:${sha256(bytes)}` !== digest) return;
  const text = isUtf8(bytes);
  const mimeType =
    skillMimeTypes[extname(path).toLowerCase()] ??
    (text ? 'text/plain' : 'application/octet-stream');
  return {
    uri,
    mimeType,
    ...(text ? { text: bytes.toString('utf8') } : { blob: bytes.toString('base64') }),
  };
}
