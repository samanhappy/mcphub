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
  let initial: fs.Stats | undefined;
  try {
    initial = fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (initial) {
    // realpathSync on a dangling symlink must fail rather than replace the link.
    if (initial.isSymbolicLink()) target = fs.realpathSync(target);
    const existing = fs.statSync(target);
    if (!existing.isFile()) throw new Error('Settings target must be a regular file');
    mode = existing.mode & 0o777;
    fs.accessSync(target, fs.constants.W_OK);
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
