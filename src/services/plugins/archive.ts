import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';

function pack(files: ReadonlyMap<string, Buffer>, storeOnly: boolean) {
  const archive = new AdmZip();
  for (const path of [...files.keys()].sort()) {
    const entry = archive.addFile(path, files.get(path)!, '', 0o100644);
    if (storeOnly) entry.header.method = 0; // ZIP STORE
    entry.header.time = new Date(2000, 0, 1);
  }
  return archive.toBuffer();
}

export function buildPluginArchive(files: ReadonlyMap<string, Buffer>, maxRatio = Infinity) {
  let zip = pack(files, false);
  const bytes = [...files.values()].reduce((total, file) => total + file.length, 0);
  // AdmZip caches compressed entries. Rebuild from the same files for the stored fallback.
  if (bytes > zip.length * maxRatio) zip = pack(files, true);
  return { zip, sha256: createHash('sha256').update(zip).digest('hex') };
}
