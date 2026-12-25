// scripts/build-servers.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

export const DEFAULT_SERVERS_DIR = path.join(projectRoot, 'servers');
export const DEFAULT_OUTPUT_PATH = path.join(projectRoot, 'servers.json');

export function loadServersFromDir(serversDir = DEFAULT_SERVERS_DIR) {
  if (!fs.existsSync(serversDir)) {
    throw new Error(`Servers directory does not exist: ${serversDir}`);
  }

  const entries = fs
    .readdirSync(serversDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const catalog = {};
  const seenLower = new Map();

  for (const filename of entries) {
    const key = filename.slice(0, -'.json'.length);
    const lowerKey = key.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(
        `Case-insensitive server key collision: "${key}" conflicts with "${seenLower.get(lowerKey)}"`,
      );
    }
    seenLower.set(lowerKey, key);

    const filePath = path.join(serversDir, filename);
    const raw = fs.readFileSync(filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Invalid JSON in servers/${filename}: ${error.message}`, { cause: error });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`servers/${filename} must contain a JSON object`);
    }

    catalog[key] = parsed;
  }

  return catalog;
}

export function buildServersJson({
  serversDir = DEFAULT_SERVERS_DIR,
  outputPath = DEFAULT_OUTPUT_PATH,
} = {}) {
  const catalog = loadServersFromDir(serversDir);
  const serialized = `${JSON.stringify(catalog, null, 2)}\n`;
  fs.writeFileSync(outputPath, serialized, 'utf8');
  return { count: Object.keys(catalog).length, outputPath };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const { count, outputPath } = buildServersJson();
  console.log(`Built ${path.relative(projectRoot, outputPath)} with ${count} servers.`);
}
