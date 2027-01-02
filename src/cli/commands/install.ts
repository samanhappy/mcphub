import fs from 'node:fs';
import { ApiClient } from '../http.js';
import { CliApiError, CliUsageError } from '../errors.js';
import { GlobalFlags, buildClient, resolveTarget, resolveTargetForPublic } from '../context.js';
import { extractFlags } from '../parse-args.js';
import { green, printJson, printLine, printWarn } from '../output.js';
import { promptLine } from '../prompts.js';
import { isDiscoveryDisabledError, notEnabledHint } from './discover.js';

// Local mirrors of the #809 controller's response shape. See
// `src/controllers/discoveryController.ts` on the implement-issue-809 branch.

interface InstallSnippet {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string; // hosted servers have a url instead of a command
  headers?: Record<string, string>;
}

interface InstallResponse {
  name: string;
  installationType: string;
  availableTypes: string[];
  mcpServers: Record<string, InstallSnippet>;
  arguments?: Record<string, { description?: string; required?: boolean; example?: string }>;
}

interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  message?: string;
}

type Destination = 'hub' | 'file' | 'stdout';

export interface InstallDeps {
  sourceClient?: ApiClient; // marketplace source (no auth needed)
  destClient?: ApiClient; // active profile hub (auth needed for /api/servers)
  fs?: Pick<
    typeof fs,
    'readFileSync' | 'writeFileSync' | 'existsSync' | 'renameSync' | 'statSync' | 'chmodSync'
  >;
  prompts?: { line: (q: string) => Promise<string> };
}

export async function run(
  args: string[],
  globals: GlobalFlags,
  deps: InstallDeps = {},
): Promise<void> {
  // --env is listed so its KEY=VALUE is not taken as the server name when it
  // comes first; collectEnvOverrides reads every occurrence from `args`.
  const { positional, flags } = extractFlags(args, {
    valued: ['--remote', '--type', '--to', '--out', '--env'],
    boolean: ['--yes', '--force', '--dry-run'],
  });

  const name = positional[0];
  if (!name) {
    throw new CliUsageError(
      'Usage: mcphub install <name> [--remote <url>] [--type <type>]\n' +
        '                 [--to hub|file|stdout] [--out <path>] [--env K=V ...]\n' +
        '                 [--dry-run] [--yes] [--force]',
    );
  }

  const dest: Destination = flags['--dry-run']
    ? 'stdout'
    : ((flags['--to'] as Destination | undefined) ?? 'hub');
  if (!['hub', 'file', 'stdout'].includes(dest)) {
    throw new CliUsageError(`--to must be one of: hub, file, stdout (got "${dest}")`);
  }

  const envOverrides = collectEnvOverrides(args);

  const sourceClient =
    deps.sourceClient ??
    new ApiClient({
      baseUrl: resolveTargetForPublic(globals, flags['--remote'] as string | undefined).baseUrl,
    });

  const typeQuery = flags['--type'] ? `?type=${encodeURIComponent(String(flags['--type']))}` : '';
  let envelope: ApiEnvelope<InstallResponse>;
  try {
    envelope = await sourceClient.get<ApiEnvelope<InstallResponse>>(
      `/discovery/servers/${encodeURIComponent(name)}/install${typeQuery}`,
    );
  } catch (e) {
    if (isDiscoveryDisabledError(e)) {
      throw new CliUsageError(notEnabledHint());
    }
    if (
      e instanceof CliApiError &&
      e.status === 404 &&
      e.body !== null &&
      typeof e.body === 'object'
    ) {
      // Surface the server's message verbatim so the "no 'docker' installation
      // method" hint reaches the user. discoveryController returns it in body.message.
      throw new CliUsageError(e.message);
    }
    throw e;
  }

  const install = envelope.data;
  const snippetKey = Object.keys(install?.mcpServers ?? {})[0];
  const snippet = install?.mcpServers?.[snippetKey];
  // Hubs that predate hosted installs answer with a snippet that has neither.
  if (!install || !snippet || (!snippet.command && !snippet.url)) {
    throw new CliUsageError('Marketplace response did not include an install snippet.');
  }

  // Merge --env overrides into the resolved snippet. The user explicitly
  // passed these so we add new keys too (e.g. DEBUG=1, optional provider keys)
  // rather than restricting overrides to whatever the marketplace declared.
  // A hosted server has no process to give them to: they fill its headers.
  if (snippet.url) {
    fillHeaders(install, snippet, envOverrides);
  } else if (Object.keys(envOverrides).length > 0) {
    snippet.env = { ...(snippet.env ?? {}), ...envOverrides };
  }

  // Prompt for required-but-unset env vars when we have a TTY and --yes isn't set.
  await fillRequiredEnv(install, snippet, {
    yes: flags['--yes'] === true,
    prompts: deps.prompts,
    given: envOverrides,
  });
  fillPlaceholders(snippet, envOverrides, dest);

  if (dest === 'stdout') {
    printJson({ mcpServers: install.mcpServers });
    return;
  }

  if (dest === 'file') {
    return writeToFile(
      install,
      flags['--out'] as string | undefined,
      !!flags['--force'],
      globals,
      deps,
    );
  }

  // dest === 'hub'
  return writeToHub(install, snippetKey, globals, deps);
}

function collectEnvOverrides(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--env') {
      const v = argv[++i];
      if (v === undefined) throw new CliUsageError('--env expects KEY=VALUE');
      const eq = v.indexOf('=');
      if (eq < 0) throw new CliUsageError(`--env expects KEY=VALUE, got: ${v}`);
      out[v.slice(0, eq)] = v.slice(eq + 1);
    } else if (token.startsWith('--env=')) {
      const v = token.slice('--env='.length);
      const eq = v.indexOf('=');
      if (eq < 0) throw new CliUsageError(`--env expects KEY=VALUE, got: ${v}`);
      out[v.slice(0, eq)] = v.slice(eq + 1);
    }
  }
  return out;
}

// Replace each ${NAME} in the headers with the matching --env value.
function fillHeaders(
  install: InstallResponse,
  snippet: InstallSnippet,
  values: Record<string, string>,
): void {
  const unused = new Set(Object.keys(values));
  const unset = new Set<string>();
  const headers = snippet.headers ?? {};
  for (const [header, template] of Object.entries(headers)) {
    headers[header] = template.replace(/\$\{(\w+)\}/g, (reference, name: string) => {
      unused.delete(name);
      // An empty value, such as --env KEY=$UNSET, does not fill it either.
      if (Object.prototype.hasOwnProperty.call(values, name) && values[name]) return values[name];
      unset.add(name);
      return reference;
    });
  }
  if (unused.size > 0) {
    throw new CliUsageError(
      `No header of the "${install.installationType}" installation uses ${[...unused].join(', ')}. ` +
        `Available types: ${install.availableTypes.join(', ')}.`,
    );
  }
  // Not an error: a hub can also expand ${NAME} from its own environment.
  if (unset.size > 0) {
    printWarn(`Headers still contain placeholders: ${[...unset].join(', ')}. Pass --env KEY=VALUE.`);
  }
}

async function fillRequiredEnv(
  install: InstallResponse,
  snippet: InstallSnippet,
  opts: { yes: boolean; prompts?: InstallDeps['prompts']; given: Record<string, string> },
): Promise<void> {
  if (!install.arguments || !snippet.env) return;
  const missing: string[] = [];
  for (const [argName, def] of Object.entries(install.arguments)) {
    if (!def.required) continue;
    const current = snippet.env[argName];
    const placeholder =
      current === undefined ||
      current === '' ||
      current === def.example ||
      (typeof current === 'string' && /<.*>/.test(current));
    if (!placeholder) continue;
    if (opts.yes) {
      missing.push(argName);
      continue;
    }
    const prompt = opts.prompts?.line ?? promptLine;
    const value = await prompt(`${argName}${def.description ? ` (${def.description})` : ''}: `);
    if (!value) {
      missing.push(argName);
      continue;
    }
    snippet.env[argName] = value;
    opts.given[argName] = value;
  }
  if (missing.length > 0) {
    throw new CliUsageError(
      `Missing required env values: ${missing.join(', ')}. Pass them via --env KEY=VALUE.`,
    );
  }
}

// Replace each ${NAME} in the env and the arguments of a server with the value of NAME:
// the one that the user gave, or one in the env that has no placeholder itself.
function fillPlaceholders(
  snippet: InstallSnippet,
  values: Record<string, string>,
  dest: Destination,
): void {
  const given = new Map(Object.entries(values).filter(([, value]) => value));
  const env = new Map(Object.entries(snippet.env ?? {}));
  const unset = new Set<string>();
  const fill = (text: string) =>
    typeof text !== 'string'
      ? text
      : text.replace(/\$\{([^}]+)\}/g, (reference, name: string) => {
          const value = given.get(name) ?? env.get(name);
          if (given.has(name) || (value && !/\$\{/.test(value))) return value as string;
          unset.add(name);
          return reference;
        });
  for (const [key, value] of env) {
    if (!given.has(key)) env.set(key, fill(value));
  }
  if (snippet.env) snippet.env = Object.fromEntries(env);
  const args = snippet.args?.map(fill);
  // A hub keeps the references in the arguments and fills them each time it starts the server.
  if (dest !== 'hub' && args) snippet.args = args;
  // Not an error: a hub can also expand ${NAME} from its own environment.
  if (unset.size > 0) {
    printWarn(`Placeholders without a value: ${[...unset].join(', ')}. Pass --env KEY=VALUE.`);
  }
}

function writeToFile(
  install: InstallResponse,
  outPath: string | undefined,
  force: boolean,
  globals: GlobalFlags,
  deps: InstallDeps,
): void {
  if (!outPath) {
    throw new CliUsageError('--to file requires --out <path>');
  }
  const reader = deps.fs ?? fs;
  let existing: { mcpServers?: Record<string, unknown> } = {};
  const fileExists = reader.existsSync(outPath);
  if (fileExists) {
    try {
      existing = JSON.parse(reader.readFileSync(outPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      throw new CliUsageError(`Failed to parse existing ${outPath}: ${(e as Error).message}`);
    }
  }
  const merged: { mcpServers: Record<string, unknown> } = {
    ...existing,
    mcpServers: { ...(existing.mcpServers ?? {}) },
  };
  for (const [k, v] of Object.entries(install.mcpServers)) {
    if (merged.mcpServers[k] && !force) {
      throw new CliUsageError(`"${k}" already present in ${outPath}. Pass --force to overwrite.`);
    }
    merged.mcpServers[k] = v;
  }
  // Atomic write: a crashed write must not leave a half-written config (the
  // target may be the user's primary Claude Desktop / OpenClaw config).
  // The rename replaces the file, so carry its permissions over: a 0600 config
  // holding API keys must not become world-readable.
  const existingMode = fileExists ? reader.statSync(outPath).mode & 0o777 : undefined;
  const tmp = `${outPath}.tmp.${process.pid}`;
  reader.writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: existingMode ?? 0o666 });
  if (existingMode !== undefined) {
    reader.chmodSync(tmp, existingMode);
  }
  reader.renameSync(tmp, outPath);
  const servers = Object.keys(install.mcpServers);
  if (globals.json) return printJson({ path: outPath, servers });
  printLine(green(`Wrote ${servers.length} server(s) to ${outPath}.`));
}

async function writeToHub(
  install: InstallResponse,
  snippetKey: string,
  globals: GlobalFlags,
  deps: InstallDeps,
): Promise<void> {
  const dest = deps.destClient ?? buildClient(resolveTarget(globals));
  const snippet = install.mcpServers[snippetKey];
  const config = snippet.url
    ? { type: 'streamable-http', url: snippet.url, headers: snippet.headers, enabled: true }
    : {
        type: 'stdio',
        command: snippet.command,
        args: snippet.args,
        env: snippet.env,
        enabled: true,
      };
  const res = await dest.post('/api/servers', { name: snippetKey, config });
  if (globals.json) {
    printJson(res);
  } else {
    printLine(
      green(
        `Installed "${snippetKey}" (${install.installationType}) into the active hub. ` +
          `Run \`mcphub servers reload ${snippetKey}\` if it doesn't connect automatically.`,
      ),
    );
  }
  if (install.availableTypes && install.availableTypes.length > 1) {
    printWarn(
      `Other installation types available: ${install.availableTypes
        .filter((t) => t !== install.installationType)
        .join(', ')}`,
    );
  }
}
