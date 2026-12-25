// scripts/validate-servers.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const serversDir = path.join(projectRoot, 'servers');

export const CANONICAL_CATEGORIES = new Set([
  'AI Systems',
  'Analytics',
  'Communication',
  'Databases',
  'Dev Tools',
  'Finance',
  'Knowledge Base',
  'MCP Tools',
  'Marketing',
  'Media Creation',
  'Messaging',
  'Productivity',
  'Professional Apps',
  'System Tools',
  'Web Services',
]);

const VALID_STDIO_TYPES = new Set([
  'stdio',
  'npm',
  'uvx',
  'docker',
  'cli',
  'python',
  'custom',
]);

const SAFE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;

function validateServerEntry(key, data) {
  const errors = [];

  if (!SAFE_KEY_PATTERN.test(key)) {
    errors.push(`Invalid server filename/key "${key}" (must match ${SAFE_KEY_PATTERN})`);
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    errors.push('Root value must be a JSON object');
    return errors;
  }

  if (typeof data.display_name !== 'string' || !data.display_name.trim()) {
    errors.push('Missing or empty string field "display_name"');
  }

  if (typeof data.description !== 'string' || !data.description.trim()) {
    errors.push('Missing or empty string field "description"');
  }

  if (data.categories !== undefined) {
    if (!Array.isArray(data.categories)) {
      errors.push('"categories" must be an array of strings');
    } else {
      for (const category of data.categories) {
        if (typeof category !== 'string' || !CANONICAL_CATEGORIES.has(category)) {
          errors.push(
            `Non-canonical category "${String(category)}". Allowed: ${Array.from(CANONICAL_CATEGORIES).sort().join(', ')}`,
          );
        }
      }
    }
  }

  if (data.tags !== undefined) {
    if (!Array.isArray(data.tags) || !data.tags.every((t) => typeof t === 'string')) {
      errors.push('"tags" must be an array of strings');
    }
  }

  if (
    !data.installations ||
    typeof data.installations !== 'object' ||
    Array.isArray(data.installations) ||
    Object.keys(data.installations).length === 0
  ) {
    errors.push('Missing or empty "installations" object');
    return errors;
  }

  for (const [installKey, method] of Object.entries(data.installations)) {
    if (!method || typeof method !== 'object' || Array.isArray(method)) {
      errors.push(`installations.${installKey} must be an object`);
      continue;
    }

    if (method.type === 'http') {
      if (typeof method.url !== 'string' || !/^https?:\/\//.test(method.url)) {
        errors.push(`installations.${installKey}.url must be a valid http(s) URL`);
      } else {
        try {
          const parsedUrl = new URL(method.url);
          if (!parsedUrl.hostname) {
            errors.push(`installations.${installKey}.url must include a hostname`);
          }
        } catch {
          errors.push(`installations.${installKey}.url is not a valid URL`);
        }
      }
    } else if (VALID_STDIO_TYPES.has(method.type)) {
      if (typeof method.command !== 'string' || !method.command.trim()) {
        errors.push(`installations.${installKey}.command must be a non-empty string`);
      }
      if (!Array.isArray(method.args) || !method.args.every((arg) => typeof arg === 'string')) {
        errors.push(`installations.${installKey}.args must be an array of strings`);
      }
    } else {
      errors.push(
        `installations.${installKey}.type "${String(method.type)}" must be "http" or one of: ${Array.from(VALID_STDIO_TYPES).join(', ')}`,
      );
    }
  }

  return errors;
}

function main() {
  if (!fs.existsSync(serversDir)) {
    console.error(`❌ Servers directory not found: ${serversDir}`);
    process.exit(1);
  }

  const dirEntries = fs.readdirSync(serversDir, { withFileTypes: true });
  const errors = [];
  const seenLower = new Map();
  let count = 0;

  for (const entry of dirEntries) {
    if (entry.name.startsWith('.')) {
      continue;
    }

    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      errors.push(`servers/${entry.name}: expected a .json file directly inside servers/`);
      continue;
    }

    const key = entry.name.slice(0, -'.json'.length);
    const lowerKey = key.toLowerCase();
    if (seenLower.has(lowerKey)) {
      errors.push(
        `servers/${entry.name}: case-insensitive key collision with servers/${seenLower.get(lowerKey)}.json`,
      );
      continue;
    }
    seenLower.set(lowerKey, key);

    const filePath = path.join(serversDir, entry.name);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      errors.push(`servers/${entry.name}: invalid JSON (${error.message})`);
      continue;
    }

    const entryErrors = validateServerEntry(key, parsed);
    for (const message of entryErrors) {
      errors.push(`servers/${entry.name}: ${message}`);
    }
    count += 1;
  }

  if (count === 0) {
    errors.push('servers/ directory contains no server JSON files');
  }

  if (errors.length > 0) {
    console.error(`❌ Server catalog validation failed with ${errors.length} error(s):`);
    for (const error of errors) {
      console.error(`  - ${error}`);
    }
    process.exit(1);
  }

  console.log(`✅ Validated ${count} server definitions in servers/.`);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  main();
}
