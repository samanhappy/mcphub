import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getSettingsPath } from '../config/index.js';
import type { StoredCredentialBinding } from '../types/index.js';

export interface CredentialBindingDao {
  // File storage has no transaction spanning the server and credential files.
  suspendForUpdate?(serverName: string): () => void;
  hasBindings(): Promise<boolean>;
  get(serverName: string, username: string): Promise<StoredCredentialBinding | null>;
  /**
   * List the usernames that hold a binding for a server. Used by maintenance
   * paths (e.g. smart routing reindex) that must reach a personal-credential
   * server on behalf of the users who can actually authenticate against it.
   */
  listUsernames(serverName: string): Promise<string[]>;
  save(binding: StoredCredentialBinding): Promise<void>;
  compareAndSave(binding: StoredCredentialBinding, expected?: string): Promise<boolean>;
  delete(filter: { serverName?: string; username?: string }): Promise<void>;
}

// Kept outside settings/config exports. Only authenticated ciphertext is persisted.
export class CredentialBindingDaoImpl implements CredentialBindingDao {
  async hasBindings(): Promise<boolean> {
    return this.readAll().length > 0;
  }

  readAll(): StoredCredentialBinding[] {
    try {
      const bindings = JSON.parse(fs.readFileSync(`${getSettingsPath()}.credentials.json`, 'utf8'));
      if (!Array.isArray(bindings)) throw new Error('Invalid credential binding store');
      return bindings;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private write(bindings: StoredCredentialBinding[]): void {
    const file = `${getSettingsPath()}.credentials.json`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(bindings), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  async get(serverName: string, username: string): Promise<StoredCredentialBinding | null> {
    return (
      this.readAll().find((item) => item.serverName === serverName && item.username === username) ??
      null
    );
  }

  async listUsernames(serverName: string): Promise<string[]> {
    return this.readAll()
      .filter((item) => item.serverName === serverName)
      .map((item) => item.username);
  }

  async save(binding: StoredCredentialBinding): Promise<void> {
    const bindings = this.readAll().filter(
      (item) => item.serverName !== binding.serverName || item.username !== binding.username,
    );
    this.write([...bindings, binding]);
  }

  async compareAndSave(binding: StoredCredentialBinding, expected?: string): Promise<boolean> {
    const bindings = this.readAll();
    const current = bindings.find(
      (row) => row.serverName === binding.serverName && row.username === binding.username,
    );
    if (current?.encryptedValues !== expected) return false;
    this.write([...bindings.filter((row) => row !== current), binding]);
    return true;
  }

  suspendForUpdate(serverName: string): () => void {
    const all = this.readAll();
    const saved = all.filter((row) => row.serverName === serverName);
    if (!saved.length) return () => {};
    this.write(all.filter((row) => row.serverName !== serverName));
    return () => {
      // Restore ciphertext only, without overwriting changes to other servers.
      const current = this.readAll();
      if (current.some((row) => row.serverName === serverName))
        throw new Error('Credential bindings changed during server update');
      this.write([...current, ...saved]);
    };
  }

  async delete(filter: { serverName?: string; username?: string }): Promise<void> {
    this.write(
      this.readAll().filter(
        (item) =>
          (filter.serverName !== undefined && item.serverName !== filter.serverName) ||
          (filter.username !== undefined && item.username !== filter.username),
      ),
    );
  }
}
