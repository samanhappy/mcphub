import { isUtf8 } from 'node:buffer';
import AdmZip from 'adm-zip';
import { CORE_SCHEMA, load } from 'js-yaml';
import {
  boundedFrontmatterYaml,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILES,
  SkillInputError,
  validateSkillPath,
} from './hostedSkillCatalog.js';
import { importSkillDirectory } from './hostedSkillImport.js';

// Directory records sit beside file entries. The cap stays above the 512-file
// limit so a normal skill archive still fits, and below the number of central
// directory headers that fit in the upload size.
export const MAX_ARCHIVE_ENTRIES = 4096;

const UNIX_TYPE_MASK = 0o170000;
const UNIX_SYMLINK = 0o120000;
const UNIX_FILE = 0o100000;
const UNIX_DIR = 0o040000;

type ArchiveFile = { path: string; bytes: Buffer };

// adm-zip reads and materializes the whole central directory before it returns any entry, so
// the entry count and directory size are checked from the end-of-central-directory record
// first. The size budget allows a long path, extra field and comment on every entry.
export const MAX_ARCHIVE_DIRECTORY_BYTES = 4 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const EOCD_SIZE = 22;
const MAX_ZIP_COMMENT = 0xffff;
const CENTRAL_HEADER_SIZE = 46;

const checkCentralDirectory = (payload: Buffer): void => {
  const lowest = Math.max(0, payload.length - EOCD_SIZE - MAX_ZIP_COMMENT);
  for (let offset = payload.length - EOCD_SIZE; offset >= lowest; offset -= 1) {
    if (payload.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    if (offset + EOCD_SIZE + payload.readUInt16LE(offset + 20) !== payload.length) continue;
    const entries = payload.readUInt16LE(offset + 10);
    const directoryBytes = payload.readUInt32LE(offset + 12);
    if (entries === 0xffff || directoryBytes === 0xffffffff) {
      throw new SkillInputError('Zip64 archives are not supported');
    }
    if (entries > MAX_ARCHIVE_ENTRIES) {
      throw new SkillInputError('Archive contains too many entries');
    }
    if (
      directoryBytes > MAX_ARCHIVE_DIRECTORY_BYTES ||
      directoryBytes < entries * CENTRAL_HEADER_SIZE
    ) {
      throw new SkillInputError('Invalid zip archive');
    }
    return;
  }
  throw new SkillInputError('Invalid zip archive');
};

const openArchive = (payload: Buffer): AdmZip.IZipEntry[] => {
  checkCentralDirectory(payload);
  try {
    return new AdmZip(payload).getEntries();
  } catch {
    throw new SkillInputError('Invalid zip archive');
  }
};

// Unix file type lives in the high 16 bits of the external attributes. Zero
// means the archive did not record one, which is normal for archives created
// on Windows.
const entryKind = (entry: AdmZip.IZipEntry): 'file' | 'directory' | 'symlink' | 'special' => {
  const type = (entry.header.attr >>> 16) & UNIX_TYPE_MASK;
  if (type === UNIX_SYMLINK) return 'symlink';
  if (type === UNIX_DIR || entry.isDirectory) return 'directory';
  if (type === 0 || type === UNIX_FILE) return 'file';
  return 'special';
};

const normalizeArchivePath = (name: string): { path: string; directory: boolean } => {
  if (name.includes('\0')) throw new SkillInputError('Path escapes the archive root');
  const slash = name.split('\\').join('/');
  if (slash.startsWith('/') || /^[a-zA-Z]:/.test(slash)) {
    throw new SkillInputError('Path escapes the archive root');
  }
  const directory = slash.endsWith('/');
  const segments = slash.split('/');
  if (directory) segments.pop();
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new SkillInputError('Path escapes the archive root');
  }
  return { path: segments.join('/'), directory };
};

const readEntryBytes = (entry: AdmZip.IZipEntry): Buffer => {
  if (entry.header.encrypted || (entry.header.method !== 0 && entry.header.method !== 8)) {
    throw new SkillInputError(
      entry.header.encrypted ? 'Encrypted zip archives are not supported' : 'Invalid zip archive',
    );
  }
  let bytes: Buffer;
  try {
    // adm-zip caps inflation at the declared size, which was already checked.
    bytes = entry.getData();
  } catch {
    throw new SkillInputError('Invalid zip archive');
  }
  if (bytes.length !== entry.header.size) throw new SkillInputError('Invalid zip archive');
  return bytes;
};

const manifestDirectoryName = (bytes: Buffer): string | undefined => {
  if (!isUtf8(bytes)) return undefined;
  const yaml = boundedFrontmatterYaml(bytes);
  if (!yaml) return undefined;
  try {
    const value = load(yaml, { schema: CORE_SCHEMA });
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const { name } = value as { name?: unknown };
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
};

const stripWrapper = (files: ArchiveFile[]): { directory?: string; files: ArchiveFile[] } => {
  const roots = new Set(files.map((file) => file.path.split('/')[0]));
  if (roots.size !== 1) return { files };
  const [root] = roots;
  if (files.some((file) => !file.path.startsWith(`${root}/`))) return { files };
  return {
    directory: root,
    files: files.map((file) => ({ ...file, path: file.path.slice(root.length + 1) })),
  };
};

const archiveFiles = (payload: Buffer): { directory: string; files: ArchiveFile[] } => {
  const entries = openArchive(payload);
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new SkillInputError('Archive contains too many entries');
  }
  if (entries.some((entry) => entry.header.encrypted)) {
    throw new SkillInputError('Encrypted zip archives are not supported');
  }

  let declaredTotal = 0;
  const pending: Array<{ path: string; entry: AdmZip.IZipEntry }> = [];
  for (const entry of entries) {
    const normalized = normalizeArchivePath(entry.entryName);
    validateSkillPath(normalized.path);
    const kind = entryKind(entry);
    if (kind === 'symlink') throw new SkillInputError('Archive contains a symbolic link');
    if (kind === 'special') {
      throw new SkillInputError('Archive contains an entry that is not a regular file');
    }
    if (kind === 'directory' || normalized.directory) continue;
    const size = entry.header.size;
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
      throw new SkillInputError('Invalid zip archive');
    }
    declaredTotal += size;
    if (declaredTotal > MAX_SKILL_BYTES) {
      throw new SkillInputError('Archive exceeds 16 MiB uncompressed');
    }
    pending.push({ path: normalized.path, entry });
  }

  if (pending.length > MAX_SKILL_FILES) {
    throw new SkillInputError('A Skill may contain at most 512 files and 16 MiB');
  }

  let actualTotal = 0;
  const files = pending.map(({ path, entry }) => {
    const bytes = readEntryBytes(entry);
    actualTotal += bytes.length;
    if (actualTotal > MAX_SKILL_BYTES) {
      throw new SkillInputError('Archive exceeds 16 MiB uncompressed');
    }
    return { path, bytes };
  });
  const stripped = stripWrapper(files);
  const manifest = stripped.files.find((file) => file.path === 'SKILL.md');
  if (!manifest) throw new SkillInputError('No SKILL.md at the archive root');
  return {
    directory: stripped.directory ?? manifestDirectoryName(manifest.bytes) ?? 'skill',
    files: stripped.files,
  };
};

export function importSkillArchive(payload: Buffer) {
  const { directory, files } = archiveFiles(payload);
  const upload = Buffer.from(
    JSON.stringify({
      directory,
      files: files.map((file) => ({ path: file.path, base64: file.bytes.toString('base64') })),
    }),
  );
  return importSkillDirectory(upload);
}
