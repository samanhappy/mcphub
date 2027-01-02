import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { getSettingsPath } from '../config/index.js';
import { getCredentialBindingDao } from '../dao/DaoFactory.js';
import { RequestContextService } from './requestContextService.js';
import { runAfterTransactionCommit } from '../db/transactionContext.js';
import { getT } from '../utils/i18n.js';
import { isDatabaseModeEnabled } from '../utils/systemConfigCache.js';
import { logger } from '../utils/logger.js';
import type { ServerConfig, StoredCredentialBinding } from '../types/index.js';
import { parsePassthroughHeader } from '../utils/passthroughHeaders.js';
import {
  CredentialBindingError,
  applyCredentialPrefix,
  isCredentialValueAllowed,
  resolveCredentialUrl,
  argumentCredentialBindings,
  credentialSlotId,
  validateCredentialTemplate,
} from '../utils/credentialTemplate.js';

export const credentialBindingEvents = new EventEmitter();

const parseEncryptionKey = (encoded: string): Buffer => {
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new CredentialBindingError(
      'Invalid encryption key: MCPHUB_CREDENTIAL_ENCRYPTION_KEY or its local key file must contain 32 random bytes, base64 encoded',
    );
  }
  return key;
};

const encryptionKey = async (allowCreate = false): Promise<Buffer> => {
  const configured = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  if (configured !== undefined) return parseEncryptionKey(configured);
  const file = `${getSettingsPath()}.credentials.key`;
  const readKey = (): Buffer | undefined => {
    try {
      return parseEncryptionKey(fs.readFileSync(file, 'utf8').trim());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      if (error instanceof CredentialBindingError) throw error;
      throw new CredentialBindingError(
        'Unable to read the personal credential encryption key file',
      );
    }
  };
  const existing = readKey();
  if (existing) return existing;
  const missing = () =>
    new CredentialBindingError(
      'Personal credential encryption key is missing. Restore the key file or MCPHUB_CREDENTIAL_ENCRYPTION_KEY before using existing bindings',
    );
  if (!allowCreate) throw missing();
  if (isDatabaseModeEnabled()) {
    throw new CredentialBindingError(
      'Database mode requires MCPHUB_CREDENTIAL_ENCRYPTION_KEY before saving personal credentials. Configure a persistent 32-byte base64 key; if bindings already exist, restore their original key. Automatic local key generation is disabled because container replacement can lose the key',
    );
  }
  const hasBindings = await getCredentialBindingDao().hasBindings();
  // Another process may have created the key while storage was being checked.
  const createdElsewhere = readKey();
  if (createdElsewhere) return createdElsewhere;
  if (hasBindings) throw missing();

  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
    try {
      // Publish a complete key atomically without replacing a concurrent creator's key.
      fs.linkSync(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const key = readKey();
    if (!key) throw missing();
    return key;
  } catch (error) {
    if (error instanceof CredentialBindingError) throw error;
    throw new CredentialBindingError(
      'Unable to persist the personal credential encryption key. Make the settings directory writable or configure MCPHUB_CREDENTIAL_ENCRYPTION_KEY',
    );
  } finally {
    fs.rmSync(temporary, { force: true });
  }
};

const bindingIdentity = (serverName: string, username: string): Buffer =>
  Buffer.from(JSON.stringify([serverName, username]));

export const encryptCredentialValues = async (
  serverName: string,
  username: string,
  values: Record<string, string>,
): Promise<string> => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await encryptionKey(true), iv);
  cipher.setAAD(bindingIdentity(serverName, username));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ciphertext.toString('base64'),
  ].join('.');
};

export const decryptCredentialValues = async (
  binding: StoredCredentialBinding,
): Promise<Record<string, string>> => {
  const key = await encryptionKey();
  try {
    const [version, iv, tag, ciphertext] = binding.encryptedValues.split('.');
    if (version !== 'v1') throw new Error('Unsupported version');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAAD(bindingIdentity(binding.serverName, binding.username));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8'),
    );
  } catch {
    throw new CredentialBindingError(
      'Unable to unlock personal credentials; ask an administrator to check the encryption key or replace your binding',
    );
  }
};

const requestLanguage = (): string | undefined => {
  const context = RequestContextService.getInstance();
  const configured = context.getHeader('x-language') ?? context.getHeader('accept-language');
  const language = Array.isArray(configured) ? configured[0] : configured;
  return language?.split(',')[0].split(';')[0].trim() || undefined;
};

const defaultMissingCredentialMessage = (serverName: string): string =>
  `Personal credentials required for '${serverName}'. Bind all required slots in Dashboard → Credentials.`;

export const missingCredentialError = (serverName: string): CredentialBindingError => {
  const fallback = defaultMissingCredentialMessage(serverName);
  const message = getT(requestLanguage())('credentials.missing', {
    serverName,
    defaultValue: fallback,
  });
  return new CredentialBindingError(message || fallback);
};

export const getCredentialBindingStatus = async (
  serverName: string,
  username: string,
  config: ServerConfig,
  includePreviews = false,
) => {
  const binding = await getCredentialBindingDao().get(serverName, username);
  const slots = validateCredentialTemplate(config) || [];
  const values = binding ? await decryptCredentialValues(binding) : {};
  const configuredSlots = slots
    .filter((slot) => isCredentialValueAllowed(slot, values[credentialSlotId(slot)]))
    .map(credentialSlotId);
  return {
    configured: slots.length > 0 && configuredSlots.length === slots.length,
    configuredSlots,
    ...(includePreviews
      ? {
          valuePreviews: Object.fromEntries(
            configuredSlots.map((id) => {
              const characters = Array.from(values[id]);
              const visible = characters.length <= 4 ? 1 : characters.length <= 8 ? 2 : 4;
              return [
                id,
                `••••${characters.length > 1 ? characters.slice(-visible).join('') : ''}`,
              ];
            }),
          ),
        }
      : {}),
    updatedAt: binding?.updatedAt ?? null,
  };
};

export const validateCredentialBindingValues = (
  config: ServerConfig,
  values: unknown,
): Record<string, string> => {
  const slots = validateCredentialTemplate(config) || [];
  if (!slots.length)
    throw new CredentialBindingError('This server has no per-user credential slots');
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new CredentialBindingError('Provide values for all declared credential slots');
  const record = values as Record<string, unknown>;
  const ids = slots.map(credentialSlotId);
  if (
    Object.keys(record).some((id) => !ids.includes(id)) ||
    ids.some(
      (id) =>
        typeof record[id] !== 'string' ||
        !(record[id] as string).trim() ||
        (record[id] as string).length > 16384 ||
        (record[id] as string).includes('\0') ||
        (id.startsWith('headers.') && /[\r\n]/.test(record[id] as string)),
    )
  )
    throw new CredentialBindingError(
      'Provide a non-empty value for every declared slot; undeclared slots and invalid header values are not allowed',
    );
  if (slots.some((slot) => !isCredentialValueAllowed(slot, record[credentialSlotId(slot)])))
    throw new CredentialBindingError('Invalid URL credential binding');
  return record as Record<string, string>;
};

export const saveCredentialBinding = async (
  serverName: string,
  username: string,
  config: ServerConfig,
  values: unknown,
  guard?: { expected: string | undefined },
): Promise<void> => {
  const record = validateCredentialBindingValues(config, values);
  const binding: StoredCredentialBinding = {
    serverName,
    username,
    encryptedValues: await encryptCredentialValues(serverName, username, record),
    updatedAt: new Date().toISOString(),
  };
  const dao = getCredentialBindingDao();
  if (guard) {
    if (!(await dao.compareAndSave(binding, guard.expected)))
      throw new CredentialBindingError('Target credentials changed; refresh and try again');
  } else await dao.save(binding);
  await runAfterTransactionCommit(() => {
    credentialBindingEvents.emit('invalidate', { serverName, username });
  });
};

// Copy only declared slots for one user; never return plaintext to the dashboard.
export const copyPersonalCredentialBinding = async (
  sourceName: string,
  targetName: string,
  username: string,
  sourceConfig: ServerConfig,
  targetConfig: ServerConfig,
  overwrite = false,
): Promise<void> => {
  if (sourceName === targetName)
    throw new CredentialBindingError('Choose a different source server');
  const sourceSlots = validateCredentialTemplate(sourceConfig) || [];
  const targetSlots = validateCredentialTemplate(targetConfig) || [];
  const canonicalId = (slot: (typeof sourceSlots)[number]) =>
    slot.target === 'headers' ? credentialSlotId(slot).toLowerCase() : credentialSlotId(slot);
  const matchingSlots = targetSlots.map((target) => ({
    target,
    source: sourceSlots.find((source) => canonicalId(source) === canonicalId(target)),
  }));
  if (!targetSlots.length || matchingSlots.some(({ source }) => !source))
    throw new CredentialBindingError('Source and target credential slots are incompatible');
  const dao = getCredentialBindingDao();
  const source = await dao.get(sourceName, username);
  if (!source) throw new CredentialBindingError('Source credentials are not configured');
  const existing = await dao.get(targetName, username);
  if (existing && !overwrite)
    throw new CredentialBindingError('Confirm overwriting the existing target credentials');
  const sourceValues = await decryptCredentialValues(source);
  const values = Object.fromEntries(
    matchingSlots.map(({ target, source }) => [
      credentialSlotId(target),
      sourceValues[credentialSlotId(source!)],
    ]),
  );
  await saveCredentialBinding(targetName, username, targetConfig, values, {
    expected: existing?.encryptedValues,
  });
};

export const deleteCredentialBindings = async (filter: {
  serverName?: string;
  username?: string;
}): Promise<void> => {
  await getCredentialBindingDao().delete(filter);
  await runAfterTransactionCommit(() => {
    credentialBindingEvents.emit('invalidate', filter);
  });
};

// Copies every binding of a server being renamed to the new name. The server
// name is part of the ciphertext's associated data, so each binding is
// re-encrypted rather than moved. The originals stay until the caller deletes
// them after the rename has succeeded. All bindings are decrypted before the
// first write: if one cannot be (missing, unreadable or wrong key, damaged
// row), nothing is written and the rename fails, so a recoverable binding is
// never discarded. A failed save removes the copies already written.
export const copyCredentialBindings = async (oldName: string, newName: string): Promise<void> => {
  const dao = getCredentialBindingDao();
  const copies: StoredCredentialBinding[] = [];
  for (const username of await dao.listUsernames(oldName)) {
    const binding = await dao.get(oldName, username);
    if (!binding) continue;
    let values: Record<string, string>;
    try {
      values = await decryptCredentialValues(binding);
    } catch (error) {
      throw new CredentialBindingError(
        `Cannot rename '${oldName}': the credential binding of user '${username}' cannot be decrypted (${error instanceof Error ? error.message : String(error)}). Restore the encryption key, or have the user replace or delete that binding, then rename again`,
      );
    }
    copies.push({
      ...binding,
      serverName: newName,
      encryptedValues: await encryptCredentialValues(newName, username, values),
    });
  }
  try {
    for (const copy of copies) await dao.save(copy);
  } catch (error) {
    await deleteCredentialBindings({ serverName: newName }).catch((cleanupError) =>
      logger.error('Failed to remove partial credential binding copies after a failed rename', {
        serverName: oldName,
        newName,
        error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      }),
    );
    throw error;
  }
  await runAfterTransactionCommit(() => {
    credentialBindingEvents.emit('invalidate', { serverName: newName });
  });
};

export const resolveCredentialBinding = async (
  serverName: string,
  username: string,
  config: ServerConfig,
) => {
  const slots = validateCredentialTemplate(config) || [];
  const binding = await getCredentialBindingDao().get(serverName, username);
  if (!binding) throw missingCredentialError(serverName);
  const values = await decryptCredentialValues(binding);
  const resolved: ServerConfig = {
    ...config,
    url: resolveCredentialUrl(config, values),
    env: { ...config.env },
    headers: { ...config.headers },
  };
  const argumentValues: Record<string, string> = Object.create(null);
  for (const slot of slots) {
    const value = values[credentialSlotId(slot)];
    if (typeof value !== 'string' || !value.length) throw missingCredentialError(serverName);
    if (slot.target === 'url') continue;
    if (slot.target === 'args') {
      argumentValues[slot.name] = value;
      continue;
    }
    if (slot.target === 'headers') {
      for (const name of Object.keys(resolved.headers!)) {
        if (name.toLowerCase() === slot.name.toLowerCase()) delete resolved.headers![name];
      }
    }
    resolved[slot.target]![slot.name] = applyCredentialPrefix(slot, value);
  }
  argumentCredentialBindings.set(resolved, argumentValues);
  // Caller-supplied passthrough headers must never override a bound slot.
  const boundHeaders = new Set(
    slots.filter((slot) => slot.target === 'headers').map((slot) => slot.name.toLowerCase()),
  );
  resolved.passthroughHeaders = config.passthroughHeaders?.filter(
    (name) => !boundHeaders.has(parsePassthroughHeader(name).target.toLowerCase()),
  );
  if (config.openapi)
    resolved.openapi = {
      ...config.openapi,
      passthroughHeaders: config.openapi.passthroughHeaders?.filter(
        (name) => !boundHeaders.has(parsePassthroughHeader(name).target.toLowerCase()),
      ),
    };
  if (config.graphql)
    resolved.graphql = {
      ...config.graphql,
      passthroughHeaders: config.graphql.passthroughHeaders?.filter(
        (name) => !boundHeaders.has(parsePassthroughHeader(name).target.toLowerCase()),
      ),
    };
  return { config: resolved, revision: binding.encryptedValues };
};
