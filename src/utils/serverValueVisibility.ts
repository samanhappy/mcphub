import { isDeepStrictEqual } from 'node:util';
import type { ServerConfig, ServerValueKeys } from '../types/index.js';
import { ServerConfigValidationError } from './serverConfigValidation.js';

export const SERVER_VALUE_FIELDS = ['env', 'headers'] as const;

export const visibleServerValueKeys = (
  config: ServerConfig,
  field: (typeof SERVER_VALUE_FIELDS)[number],
): string[] => {
  const keys = config.visibleValues?.[field];
  return Array.isArray(keys) ? keys : [];
};

export const presentServerValues = <T extends object>(
  source: T,
): T & { hiddenValues?: ServerValueKeys } => {
  const config = source as ServerConfig;
  const output = { ...source } as T & ServerConfig & { hiddenValues?: ServerValueKeys };
  const hiddenValues: ServerValueKeys = {};
  for (const field of SERVER_VALUE_FIELDS) {
    if (!config[field]) continue;
    const visible = new Set(visibleServerValueKeys(config, field));
    const entries = Object.entries(config[field]);
    output[field] = Object.fromEntries(entries.filter(([key]) => visible.has(key)));
    const hidden = entries.filter(([key]) => !visible.has(key)).map(([key]) => key);
    if (hidden.length) hiddenValues[field] = hidden;
  }
  if (Object.keys(hiddenValues).length) output.hiddenValues = hiddenValues;
  else delete output.hiddenValues;
  return output;
};

export const readServerValueKeys = (value: unknown): ServerValueKeys => {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ServerConfigValidationError('Expected env and headers key lists');
  }
  const fields: ServerValueKeys = {};
  for (const [field, keys] of Object.entries(value)) {
    if (
      (field !== 'env' && field !== 'headers') ||
      !Array.isArray(keys) ||
      !keys.every((key) => typeof key === 'string' && key.trim().length > 0)
    ) {
      throw new ServerConfigValidationError('Expected env and headers key lists');
    }
    fields[field] = [...new Set<string>(keys)];
  }
  return fields;
};

export const applyServerValueUpdates = (
  input: ServerConfig & {
    retainValues?: ServerValueKeys;
    removeValues?: ServerValueKeys;
    expectedVisibleValues?: ServerValueKeys;
    hiddenValues?: ServerValueKeys;
  },
  stored: ServerConfig,
): ServerConfig => {
  const { retainValues, removeValues, expectedVisibleValues, hiddenValues, ...config } = input;
  if (expectedVisibleValues !== undefined) {
    const expected = readServerValueKeys(expectedVisibleValues);
    const changed = SERVER_VALUE_FIELDS.some(
      (field) =>
        !isDeepStrictEqual(
          [...(expected[field] ?? [])].sort(),
          [...visibleServerValueKeys(stored, field)].sort(),
        ),
    );
    if (changed)
      throw new ServerConfigValidationError('Value visibility changed. Reload and try again.');
  }
  const retained = readServerValueKeys(retainValues);
  const removed = readServerValueKeys(removeValues);
  const echoed = readServerValueKeys(hiddenValues);

  for (const field of SERVER_VALUE_FIELDS) {
    const current = stored[field] ?? {};
    const replacements = config[field] ?? {};
    const remove = removed[field];
    const keep =
      retained[field] ??
      echoed[field]?.filter(
        (key) => !Object.prototype.hasOwnProperty.call(replacements, key) && !remove?.includes(key),
      );
    if (!keep?.length && !remove) continue;
    const entries = (keep ?? []).map((key) => {
      if (
        !Object.prototype.hasOwnProperty.call(current, key) ||
        Object.prototype.hasOwnProperty.call(replacements, key) ||
        remove?.includes(key)
      ) {
        throw new ServerConfigValidationError(
          'Saved values changed or overlap replacements. Reload and try again.',
        );
      }
      return [key, current[key]];
    });
    const remaining = remove
      ? Object.fromEntries(Object.entries(current).filter(([key]) => !remove.includes(key)))
      : Object.fromEntries(entries);
    config[field] = { ...remaining, ...replacements };
  }
  return config;
};

export const hasHiddenServerValues = (config: ServerConfig): boolean =>
  SERVER_VALUE_FIELDS.some((field) => {
    const visible = visibleServerValueKeys(config, field);
    return Object.keys(config[field] ?? {}).some((key) => !visible.includes(key));
  });
