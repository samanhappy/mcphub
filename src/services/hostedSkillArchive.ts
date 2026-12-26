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

export class InvalidSkillArchiveError extends SkillInputError {
  readonly code = 'invalid_skill_archive';

  constructor() {
    super('Invalid zip archive');
  }
}

// adm-zip reads and materializes the whole central directory before it returns any entry, and
// it walks that directory by the length fields inside each header, not by the size the
// end-of-central-directory record declares. So this walks the same headers first: the same
// record adm-zip picks, the same entry count and start offset, advancing by the same header
// lengths. Every step stays inside the declared directory, which is itself within the budget,
// so adm-zip reads exactly the bytes counted here. The budget allows a long path, extra field
// and comment on every entry.
export const MAX_ARCHIVE_DIRECTORY_BYTES = 4 * 1024 * 1024;

// A Skill path is at most 1024 characters, which is at most 4096 bytes of UTF-8. A longer name
// cannot become a valid path, so it is refused before adm-zip builds anything from it.
const MAX_ENTRY_NAME_BYTES = 4096;

// adm-zip builds each parent directory prefix of each name as its own string, so its work grows
// with the total length of those prefixes, not with the number of distinct directories.
const MAX_ARCHIVE_PREFIX_BYTES = 4 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const EOCD_SIZE = 22;
const MAX_ZIP_COMMENT = 0xffff;
const CENTRAL_SIGNATURE = 0x02014b50;
const CENTRAL_HEADER_SIZE = 46;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_RECORD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIZE = 20;

// Same scan adm-zip does: from the end, take the first record signature, then let a record
// signature within the next 20 bytes replace it. A Zip64 marker is refused outright.
const findEndOfDirectory = (payload: Buffer): number => {
  let lowest = Math.max(0, payload.length - EOCD_SIZE - MAX_ZIP_COMMENT);
  let found = -1;
  for (let offset = payload.length - EOCD_SIZE; offset >= lowest; offset -= 1) {
    if (payload[offset] !== 0x50) continue;
    const signature = payload.readUInt32LE(offset);
    if (signature === EOCD_SIGNATURE) {
      found = offset;
      lowest = Math.max(0, offset - ZIP64_LOCATOR_SIZE);
    } else if (signature === ZIP64_LOCATOR_SIGNATURE || signature === ZIP64_RECORD_SIGNATURE) {
      throw new SkillInputError('Zip64 archives are not supported');
    }
  }
  if (found < 0) throw new InvalidSkillArchiveError();
  return found;
};

const checkCentralDirectory = (payload: Buffer): void => {
  const end = findEndOfDirectory(payload);
  if (end + EOCD_SIZE + payload.readUInt16LE(end + 20) !== payload.length) {
    throw new InvalidSkillArchiveError();
  }
  const entries = payload.readUInt16LE(end + 8);
  const totalEntries = payload.readUInt16LE(end + 10);
  const directoryBytes = payload.readUInt32LE(end + 12);
  const directoryOffset = payload.readUInt32LE(end + 16);
  if (
    entries === 0xffff ||
    totalEntries === 0xffff ||
    directoryBytes === 0xffffffff ||
    directoryOffset === 0xffffffff
  ) {
    throw new SkillInputError('Zip64 archives are not supported');
  }
  if (entries > MAX_ARCHIVE_ENTRIES || totalEntries > MAX_ARCHIVE_ENTRIES) {
    throw new SkillInputError('Archive contains too many entries');
  }
  const limit = directoryOffset + directoryBytes;
  if (entries !== totalEntries || directoryBytes > MAX_ARCHIVE_DIRECTORY_BYTES || limit > end) {
    throw new InvalidSkillArchiveError();
  }
  // Once it has the entries, adm-zip adds a temporary record for every parent directory a name
  // implies and no entry declares. Count those the same way, so the records adm-zip will create
  // stay inside the entry limit together with the entries themselves. A directory entry may
  // follow the files inside it, so the limit is applied after every name has been read.
  const parentDirectories = new Set<string>();
  const declaredDirectories = new Set<string>();
  let prefixBytes = 0;
  let cursor = directoryOffset;
  for (let index = 0; index < entries; index += 1) {
    if (
      cursor + CENTRAL_HEADER_SIZE > limit ||
      payload.readUInt32LE(cursor) !== CENTRAL_SIGNATURE
    ) {
      throw new InvalidSkillArchiveError();
    }
    const nameLength = payload.readUInt16LE(cursor + 28);
    // File name, extra field and comment lengths.
    const next =
      cursor +
      CENTRAL_HEADER_SIZE +
      nameLength +
      payload.readUInt16LE(cursor + 30) +
      payload.readUInt16LE(cursor + 32);
    if (next > limit) throw new InvalidSkillArchiveError();
    if (nameLength > MAX_ENTRY_NAME_BYTES) throw new SkillInputError('Invalid Skill file path');
    const nameStart = cursor + CENTRAL_HEADER_SIZE;
    const nameEnd = nameStart + nameLength;
    for (
      let slash = payload.indexOf(0x2f, nameStart);
      slash !== -1 && slash < nameEnd;
      slash = payload.indexOf(0x2f, slash + 1)
    ) {
      // Checked before the prefix is built, so this scan stays inside the same budget.
      prefixBytes += slash + 1 - nameStart;
      if (prefixBytes > MAX_ARCHIVE_PREFIX_BYTES) {
        throw new SkillInputError('Archive paths are nested too deeply');
      }
      // A trailing slash makes the name itself the directory record.
      const directory = payload.toString('latin1', nameStart, slash + 1);
      (slash + 1 === nameEnd ? declaredDirectories : parentDirectories).add(directory);
    }
    cursor = next;
  }
  if (cursor !== limit) throw new InvalidSkillArchiveError();
  let records = entries;
  for (const directory of parentDirectories) {
    if (!declaredDirectories.has(directory)) records += 1;
  }
  if (records > MAX_ARCHIVE_ENTRIES) {
    throw new SkillInputError('Archive contains too many entries');
  }
};

const openArchive = (payload: Buffer): AdmZip.IZipEntry[] => {
  checkCentralDirectory(payload);
  try {
    return new AdmZip(payload).getEntries();
  } catch {
    throw new InvalidSkillArchiveError();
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
  if (entry.header.encrypted) {
    throw new SkillInputError('Encrypted zip archives are not supported');
  }
  if (entry.header.method !== 0 && entry.header.method !== 8) {
    throw new InvalidSkillArchiveError();
  }
  let bytes: Buffer;
  try {
    // adm-zip caps inflation at the declared size, which was already checked.
    bytes = entry.getData();
  } catch {
    throw new InvalidSkillArchiveError();
  }
  if (bytes.length !== entry.header.size) throw new InvalidSkillArchiveError();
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
      throw new InvalidSkillArchiveError();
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
