import fs from 'node:fs';
import path from 'node:path';

/**
 * Replace a settings document atomically, on the same filesystem.
 * The private directory also prevents a partially written file from exposing
 * secrets. Keep a configured symlink intact by replacing its real target.
 * Never fall back to truncating the live file on a failed rename.
 */
export function writeSettingsAtomically(filename: string, value: unknown): void {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) throw new TypeError('Settings must be JSON serializable');

  let target = path.resolve(filename);
  let mode = 0o600;
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) target = fs.realpathSync(target);
    const existing = fs.statSync(target);
    if (!existing.isFile()) throw new Error('Settings target must be a regular file');
    // Preserve existing access restrictions; do not broaden them.
    mode = existing.mode & 0o777;
    fs.accessSync(target, fs.constants.W_OK);
  } catch (error) {
    // A missing file is allowed, but a dangling symlink or other error is not.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (fs.existsSync(filename) || target !== path.resolve(filename)) throw error;
    try {
      fs.lstatSync(filename);
      throw new Error('Settings target cannot be resolved');
    } catch (missing) {
      if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') throw missing;
    }
  }

  const temporaryDirectory = fs.mkdtempSync(path.join(path.dirname(target), '.mcphub-settings-'));
  const temporary = path.join(temporaryDirectory, 'settings.json');
  try {
    fs.writeFileSync(temporary, serialized, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, target);
  } finally {
    // Never report a failed write solely because cleanup failed after commit.
    try {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    } catch {
      // The private directory remains inaccessible to other users.
    }
  }
}
