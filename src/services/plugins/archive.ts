import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';

export function buildPluginArchive(files: ReadonlyMap<string, Buffer>) {
  const archive = new AdmZip();
  for (const path of [...files.keys()].sort()) {
    const entry = archive.addFile(path, files.get(path)!, '', 0o100644);
    entry.header.time = new Date(2000, 0, 1);
  }
  const zip = archive.toBuffer();
  return { zip, sha256: createHash('sha256').update(zip).digest('hex') };
}
