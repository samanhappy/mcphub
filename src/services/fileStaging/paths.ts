import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { getDataDir } from '../../utils/dataDir.js';
import { StagingError } from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OWNER_HASH_RE = /^[a-f0-9]{64}$/;

export const isValidOwnerHash = (hash: unknown): hash is string =>
  typeof hash === 'string' && OWNER_HASH_RE.test(hash);

/**
 * A derived path must stay under its root. Every path component built from
 * ledger data is also shape-validated, so this is the last line of defence
 * against a tampered or corrupt record.
 */
const assertWithinRoot = (root: string, target: string): string => {
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  const relative = path.relative(base, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Staged path escapes the staging root');
  }
  return resolved;
};

/** Ref ids are UUIDs; anything else never touches the filesystem. */
export const isValidRefId = (id: string): boolean =>
  typeof id === 'string' && UUID_RE.test(id);

// Exact only: no trimming, no case folding, v4 only (refs are randomUUID()).
// Callers normalize user input before building a plan; a loose parser here
// would let two spellings of one ref slip past duplicate detection.
export const parseRef = (ref: unknown): string | undefined => {
  if (typeof ref !== 'string') return undefined;
  const match = /^mcpfile:\/\/([0-9a-f-]{36})$/.exec(ref);
  return match && isValidRefId(match[1]) ? match[1] : undefined;
};

export const makeRef = (id: string): string => `mcpfile://${id}`;

/** Storage root: under the hub cwd so the trusted SSH server's local-root check applies. */
export const getStagingRoot = (): string =>
  path.resolve(process.env.MCPHUB_STAGING_ROOT ?? path.join(getDataDir(), 'uploads', 'staging'));

/** Authoritative ledger lives outside the tool-writable staging root. */
export const getStagingStateDir = (): string =>
  path.resolve(process.env.MCPHUB_STAGING_STATE_DIR ?? path.join(getDataDir(), 'staging-state'));

export const principalDir = (root: string, ownerHash: string): string => {
  if (!isValidOwnerHash(ownerHash)) throw new Error('Invalid staging owner');
  return assertWithinRoot(root, path.join(root, ownerHash));
};

export const refDir = (root: string, ownerHash: string, id: string): string => {
  if (!isValidRefId(id)) throw new Error('Invalid staging reference id');
  return assertWithinRoot(root, path.join(principalDir(root, ownerHash), id.toLowerCase()));
};

export const contentPath = (root: string, ownerHash: string, id: string): string =>
  path.join(refDir(root, ownerHash, id), 'content');

export const metaPath = (root: string, ownerHash: string, id: string): string =>
  path.join(refDir(root, ownerHash, id), 'meta.json');

/**
 * Deepest existing ancestor of `resolved` plus the components this call still
 * has to create below it. A symlinked component is refused unless
 * `trustAncestor` accepts it as deployment configuration.
 */
const walkToExistingAncestor = async (
  resolved: string,
  trustAncestor: (candidate: string) => boolean,
): Promise<{ missing: string[]; existing: string }> => {
  const missing: string[] = [];
  let existing = resolved;
  for (;;) {
    const stat = await fs.lstat(existing).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (stat) {
      const link = stat.isSymbolicLink();
      if (link && !trustAncestor(existing)) {
        throw new Error(`Refusing to use symlinked directory component: ${existing}`);
      }
      if (!link && !stat.isDirectory()) {
        throw new Error(`Path component is not a directory: ${existing}`);
      }
      return { missing, existing };
    }
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
};

/**
 * Create a directory (0700) below the deepest existing ancestor of the staging
 * root.
 *
 * Components above the staging root are deployment configuration, not staging
 * data: the root may sit under a symlink (macOS `/tmp` -> `/private/tmp`, or
 * any deployment whose staging root is reached through one), and walking from
 * `/` would refuse every call there. The staging root and everything below it
 * must be real directories: a same-UID tool could otherwise relocate the tree.
 */
export const ensureDirectory = async (
  dir: string,
  mode = 0o700,
  root = getStagingRoot(),
): Promise<void> => {
  const resolved = path.resolve(dir);
  const boundary = path.resolve(root);
  const staging = `${boundary}${path.sep}`;
  // The staging root and everything below it must be real directories; above
  // the root a symlink is deployment configuration (macOS `/tmp` ->
  // `/private/tmp`, or a staging root reached through a link).
  const trustAncestor = (candidate: string): boolean =>
    candidate !== boundary && !candidate.startsWith(staging);
  const { missing, existing } = await walkToExistingAncestor(resolved, trustAncestor);
  let base = await fs.realpath(existing);
  // The staging root itself is missing: recreate it under its parent, whose
  // path above the root is trusted as deployment configuration.
  if (existing === boundary && missing[0] === path.basename(boundary)) {
    missing.shift();
    base = path.dirname(boundary);
  }
  let current = base;
  for (const part of missing) {
    current = path.join(current, part);
    try {
      await fs.mkdir(current, { mode });
    } catch (mkdirError) {
      // A competing request may create the same principal directory between
      // the lstat above and this mkdir. Accept the winner only after
      // re-validating the result, so the symlink check is not weakened.
      if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to use symlinked directory component: ${current}`, {
          cause: mkdirError,
        });
      }
      if (!stat.isDirectory()) {
        throw new Error(`Path component is not a directory: ${current}`, { cause: mkdirError });
      }
    }
  }
};

/**
 * Open a staged file without following a symlink at the leaf. Platforms
 * without O_NOFOLLOW fail closed: a silent plain open would follow the link.
 */
export const openNoFollow = async (file: string, flags: number): Promise<fs.FileHandle> => {
  const noFollow = fsConstants.O_NOFOLLOW;
  if (typeof noFollow !== 'number') {
    throw new StagingError('unsupported', 'This platform cannot open staged files without following symlinks');
  }
  return fs.open(file, flags | noFollow);
};

export interface FileDigest {
  size: number;
  sha256: string;
}

/**
 * Hash a staged file while checking it is a regular, single-link file. Used at
 * finalize and before a download; the caller must already have verified the
 * parent components.
 */
export const digestFile = async (file: string): Promise<FileDigest> => {
  const handle = await openNoFollow(file, fsConstants.O_RDONLY);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Staged content is not a regular file');
    if (stat.nlink !== 1) throw new Error('Staged content has multiple hard links');
    const hash = createHash('sha256');
    const stream = handle.createReadStream({ autoClose: false });
    for await (const chunk of stream) hash.update(chunk as Buffer);
    return { size: stat.size, sha256: hash.digest('hex') };
  } finally {
    await handle.close();
  }
};

/** Refuse to start a write/reservation when the staging volume is nearly full. */
export const assertDiskCapacity = async (dir: string, requiredBytes: number): Promise<void> => {
  try {
    const stats = await fs.statfs(dir);
    if (stats.bavail * stats.bsize < requiredBytes) {
      throw new StagingError('quota-exceeded', 'Staging volume is full');
    }
  } catch (error) {
    if (error instanceof StagingError) throw error;
    // statfs is unavailable on some platforms; quota accounting still applies.
  }
};

/**
 * Write `data` to a fresh 0600 temp file beside `target` and fsync it, without
 * publishing it. The caller renames it into place, which is the expensive part
 * of an upload to keep outside a database transaction.
 */
export const writeFileTemp = async (target: string, data: string | Buffer): Promise<string> => {
  const dir = path.dirname(target);
  await ensureDirectory(dir);
  const temp = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return temp;
};

/** Publish a temp file produced by `writeFileTemp` and fsync the directory. */
export const publishFileTemp = async (temp: string, target: string): Promise<void> => {
  const dir = path.dirname(target);
  await fs.rename(temp, target);
  try {
    const dirHandle = await fs.open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Directory fsync is not supported everywhere; the rename is still atomic.
  }
};

/** Write a file atomically (temp + fsync + rename) with 0600 permissions. */
export const writeFileAtomic = async (target: string, data: string | Buffer): Promise<void> => {
  const temp = await writeFileTemp(target, data);
  await publishFileTemp(temp, target);
};

export const removeIfExists = async (target: string): Promise<void> => {
  try {
    await fs.rm(target, { recursive: true, force: true });
  } catch {
    // Cleanup is best-effort; a leftover is swept on the next startup.
  }
};

/**
 * Verify that every existing component under `root` down to `target` is a real
 * directory/file, not a symlink. Closes the lstat/mkdir race and the
 * post-creation swap that a tool with the per-principal cwd could attempt.
 */
export const assertNoSymlinkComponents = async (root: string, target: string): Promise<void> => {
  const base = path.resolve(root);
  const resolved = assertWithinRoot(root, target);
  const relative = path.relative(base, resolved);
  let current = base;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked path component: ${current}`);
    }
  }
};
