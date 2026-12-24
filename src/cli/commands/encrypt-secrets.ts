import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { GlobalFlags } from '../context.js';
import { CliUsageError } from '../errors.js';
import { printJson, printLine } from '../output.js';
import {
  decryptServerSecretValue,
  encryptServerSecretValue,
  getServerSecretEncryptionKey,
  isEncryptedServerSecret,
  mapOAuthSecrets,
} from '../../utils/serverSecretEncryption.js';

type Counts = { servers: number; values: number };
const fields = ['env', 'headers', 'oauth'] as const;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid record');
  return value as Record<string, unknown>;
}

function convert(server: Record<string, unknown>, counts: Counts, dryRun: boolean) {
  const before = counts.values;
  const visit: typeof encryptServerSecretValue = (field, name, value) => {
    if (isEncryptedServerSecret(value)) {
      decryptServerSecretValue(field, name, value);
      return value;
    }
    counts.values++;
    return dryRun ? value : encryptServerSecretValue(field, name, value);
  };
  for (const field of fields) {
    if (server[field] == null) continue;
    const data = record(server[field]);
    if (field === 'oauth') {
      server.oauth = mapOAuthSecrets(data, visit);
    } else {
      for (const [name, value] of Object.entries(data)) {
        if (typeof value === 'string') data[name] = visit(field, name, value);
      }
    }
  }
  if (counts.values === before) return false;
  counts.servers++;
  return true;
}

function migrateFile(file: string, counts: Counts, dryRun: boolean) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a regular file');
  const original = fs.readFileSync(file, 'utf8');
  const settings = JSON.parse(original.replace(/^\uFEFF/, ''));
  for (const server of Object.values(record(settings.mcpServers))) {
    convert(record(server), counts, dryRun);
  }
  if (dryRun || !counts.values) return;

  // Offline only. Detect edits during conversion before replacing the file atomically.
  const temp = file + '.' + randomUUID();
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(settings, null, 2) + '\n');
    const owner = fs.fstatSync(fd);
    if (owner.uid !== stat.uid || owner.gid !== stat.gid) fs.fchownSync(fd, stat.uid, stat.gid);
    fs.fchmodSync(fd, stat.mode & 0o777);
    fs.fsyncSync(fd);
    if (fs.readFileSync(file, 'utf8') !== original) throw new Error('Settings changed');
    fs.renameSync(temp, file);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
  }
}

async function migrateDatabase(url: string, counts: Counts, dryRun: boolean) {
  // Avoid application bootstrap, schema synchronization and seed writes.
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    await client.query(dryRun ? 'BEGIN READ ONLY' : 'BEGIN');
    const { rows } = await client.query(
      'SELECT id, env, headers, oauth FROM servers ORDER BY id' + (dryRun ? '' : ' FOR UPDATE'),
    );
    for (const row of rows) {
      const server: Record<string, unknown> = {};
      for (const field of fields) {
        if (row[field]) server[field] = JSON.parse(row[field]);
      }
      if (convert(server, counts, dryRun) && !dryRun) {
        const values = fields.map((field) =>
          server[field] === undefined ? row[field] : JSON.stringify(server[field]),
        );
        const result = await client.query(
          'UPDATE servers SET env=$1, headers=$2, oauth=$3 WHERE id=$4',
          [...values, row.id],
        );
        if (result.rowCount !== 1) throw new Error('Server update failed');
      }
    }
    await client.query('COMMIT');
  } finally {
    // Closing an uncommitted connection rolls back the entire batch.
    await client.end();
  }
}

export async function run(args: string[], globals: GlobalFlags): Promise<void> {
  const dryRun = args.includes('--dry-run');
  const target = args.filter((arg) => arg !== '--dry-run');
  const database = target.length === 1 && target[0] === '--database';
  const file = target.length === 2 && target[0] === '--file' ? target[1] : undefined;
  if (
    (!database && (!file || file.startsWith('-'))) ||
    globals.url !== undefined ||
    globals.token !== undefined ||
    globals.profile !== undefined ||
    globals.bearer
  ) {
    throw new CliUsageError(
      'Usage: mcphub encrypt-secrets (--file <path> | --database) [--dry-run] [--json]',
    );
  }
  if (!getServerSecretEncryptionKey())
    throw new CliUsageError('Set MCPHUB_CREDENTIAL_ENCRYPTION_KEY before running encrypt-secrets.');
  const url = process.env.DB_URL;
  if (database && !url?.match(/^postgres(ql)?:\/\/[^/?#]+/))
    throw new CliUsageError('Set DB_URL to a PostgreSQL connection URL.');
  const counts = { servers: 0, values: 0 };
  try {
    if (file) migrateFile(file, counts, dryRun);
    else if (url) await migrateDatabase(url, counts, dryRun);
  } catch {
    // DB errors and JSON parse errors can include raw secret material.
    throw new CliUsageError(
      'Encryption failed. Check storage access, settings format, existing ciphertext and encryption key.',
    );
  }
  if (globals.json) printJson({ dryRun, ...counts });
  else
    printLine(
      `${dryRun ? 'Would encrypt' : 'Encrypted'} ${counts.values} value${counts.values === 1 ? '' : 's'} across ${counts.servers} server${counts.servers === 1 ? '' : 's'}.`,
    );
}
