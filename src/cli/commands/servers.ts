import fs from 'node:fs';
import { ApiClient } from '../http.js';
import { CliUsageError } from '../errors.js';
import { GlobalFlags, buildClient, resolveTarget } from '../context.js';
import { extractFlags } from '../parse-args.js';
import { green, printJson, printLine, printTable } from '../output.js';
import type { ServerConfig, ServerInfo } from '../../types/index.js';

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  message?: string;
}

export interface ServersDeps {
  client?: ApiClient;
  fs?: Pick<typeof fs, 'readFileSync'>;
}

export async function run(
  args: string[],
  globals: GlobalFlags,
  deps: ServersDeps = {},
): Promise<void> {
  const sub = args.shift();
  const client = deps.client ?? buildClient(resolveTarget(globals));
  switch (sub) {
    case undefined:
    case 'list':
      return list(client, globals);
    case 'get':
      return get(client, args, globals);
    case 'add':
      return add(client, args, globals, deps);
    case 'remove':
      return remove(client, args, globals);
    case 'toggle':
      return toggle(client, args, globals);
    case 'reload':
      return reload(client, args, globals);
    case 'reinstall':
      return reinstall(client, args, globals);
    default:
      throw new CliUsageError(`Unknown servers subcommand: ${sub}`);
  }
}

async function list(client: ApiClient, globals: GlobalFlags): Promise<void> {
  const res = await client.get<ApiResponse<ServerInfo[]>>('/api/servers');
  const servers = res.data ?? [];
  if (globals.json) {
    printJson(servers);
    return;
  }
  printTable(
    servers.map((s) => ({
      name: s.name,
      status: s.status,
      tools: s.tools?.length ?? 0,
      owner: s.owner ?? '',
      error: s.error ?? '',
    })),
    ['name', 'status', 'tools', 'owner', 'error'],
  );
}

async function get(client: ApiClient, args: string[], globals: GlobalFlags): Promise<void> {
  const name = args[0];
  if (!name) throw new CliUsageError('Usage: mcphub servers get <name>');
  const res = await client.get<ApiResponse<ServerConfig | ServerInfo>>(
    `/api/servers/${encodeURIComponent(name)}`,
  );
  if (globals.json) {
    printJson(res.data);
    return;
  }
  printLine(JSON.stringify(res.data, null, 2));
}

// --enabled and --disabled are booleans, and --flag=false is stored as false.
// Inline add used to look only at --disabled, so --enabled=false still created
// an enabled server. --from-file ignored both flags.
function enabledFromAddFlags(flags: Record<string, string | boolean>): boolean | undefined {
  const enabled = flags['--enabled'];
  const disabled = flags['--disabled'];
  if (enabled !== undefined && disabled !== undefined) {
    throw new CliUsageError('--enabled and --disabled cannot be used together');
  }
  if (disabled === true || enabled === false) return false;
  if (disabled === false || enabled === true) return true;
  return undefined;
}

async function add(
  client: ApiClient,
  args: string[],
  globals: GlobalFlags,
  deps: ServersDeps,
): Promise<void> {
  // --arg and --env are listed so their values, which may look like the flags
  // below (`--arg --url`), are skipped here. collectRepeated reads every one.
  const addValuedFlags = [
    '--from-file',
    '--type',
    '--command',
    '--url',
    '--description',
    '--arg',
    '--env',
  ];
  const { positional, flags } = extractFlags(args, {
    valued: addValuedFlags,
    boolean: ['--enabled', '--disabled'],
  });
  const name = positional[0];
  if (!name) {
    throw new CliUsageError(
      'Usage: mcphub servers add <name> --from-file <path>\n' +
        '   or  mcphub servers add <name> --type <stdio|sse|streamable-http|openapi|graphql> [--url ...] [--command ...] [--arg ...] [--env K=V ...]',
    );
  }

  const enabled = enabledFromAddFlags(flags);

  let config: ServerConfig;
  if (flags['--from-file']) {
    const path = flags['--from-file'] as string;
    const raw = (deps.fs ?? fs).readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    config = JSON.parse(raw) as ServerConfig;
    // --disabled used to be ignored here, so a file with enabled:true was added enabled.
    if (enabled !== undefined) {
      config = { ...config, enabled };
    }
  } else {
    const argArgs = collectRepeated(args, '--arg', addValuedFlags);
    const envEntries = collectRepeated(args, '--env', addValuedFlags).map((kv) => {
      const idx = kv.indexOf('=');
      if (idx < 0) throw new CliUsageError(`--env expects KEY=VALUE, got: ${kv}`);
      return [kv.slice(0, idx), kv.slice(idx + 1)] as const;
    });
    const type = (flags['--type'] as ServerConfig['type']) || 'stdio';
    const url = flags['--url'] as string | undefined;
    config = {
      type,
      description: flags['--description'] as string | undefined,
      command: flags['--command'] as string | undefined,
      args: argArgs.length > 0 ? argArgs : undefined,
      env: envEntries.length > 0 ? Object.fromEntries(envEntries) : undefined,
      // The hub reads the address of an OpenAPI spec from openapi.url.
      ...(type === 'openapi' && url ? { openapi: { url } } : { url }),
      enabled: enabled ?? true,
    };
  }

  const res = await client.post<ApiResponse<unknown>>('/api/servers', { name, config });
  if (globals.json) {
    printJson(res);
    return;
  }
  printLine(green(`Added server "${name}".`));
}

async function remove(client: ApiClient, args: string[], globals: GlobalFlags): Promise<void> {
  const name = args[0];
  if (!name) throw new CliUsageError('Usage: mcphub servers remove <name>');
  const res = await client.delete(`/api/servers/${encodeURIComponent(name)}`);
  if (globals.json) return printJson(res);
  printLine(green(`Removed server "${name}".`));
}

async function toggle(client: ApiClient, args: string[], globals: GlobalFlags): Promise<void> {
  const { positional, flags } = extractFlags(args, { boolean: ['--on', '--off'] });
  const name = positional[0];
  // Unknown flags are positional too. A typo like `demo --of` must not flip the server.
  if (!name || positional.length !== 1) {
    throw new CliUsageError('Usage: mcphub servers toggle <name> [--on|--off]');
  }
  const on = flags['--on'];
  const off = flags['--off'];
  if (on !== undefined && off !== undefined) {
    throw new CliUsageError('--on and --off cannot be used together');
  }
  const path = `/api/servers/${encodeURIComponent(name)}`;
  let enabled: boolean;
  if (on !== undefined) {
    enabled = on === true;
  } else if (off !== undefined) {
    enabled = off !== true;
  } else {
    // The hub needs the new state, so look up the current one and flip it.
    // A server without an "enabled" field is enabled.
    const current = await client.get<ApiResponse<{ config?: ServerConfig }>>(path);
    enabled = current.data?.config?.enabled === false;
  }
  const res = await client.post(`${path}/toggle`, { enabled });
  if (globals.json) return printJson(res);
  printLine(green(`Toggled server "${name}" (now ${enabled ? 'enabled' : 'disabled'}).`));
}

async function reload(client: ApiClient, args: string[], globals: GlobalFlags): Promise<void> {
  const name = args[0];
  if (!name) throw new CliUsageError('Usage: mcphub servers reload <name>');
  const res = await client.post(`/api/servers/${encodeURIComponent(name)}/reload`, {});
  if (globals.json) return printJson(res);
  printLine(green(`Reloaded server "${name}".`));
}

async function reinstall(client: ApiClient, args: string[], globals: GlobalFlags): Promise<void> {
  const name = args[0];
  if (!name) throw new CliUsageError('Usage: mcphub servers reinstall <name>');
  const res = await client.post<ApiResponse<unknown>>(
    `/api/servers/${encodeURIComponent(name)}/reinstall`,
    {},
  );
  if (globals.json) return printJson(res);
  if (res.message) {
    printLine(green(res.message));
  } else {
    printLine(green(`Reinstall initiated for server "${name}".`));
  }
}

// Helper: pull every occurrence of `--flag <value>` out of argv. extractFlags
// only captures the last occurrence, so repeated flags need this scan. Values
// may legitimately start with `--` (e.g. `--arg --version` for a wrapped CLI);
// we consume them unconditionally and skip the next index so we don't re-scan
// the value as another flag boundary.
function collectRepeated(argv: string[], flag: string, allValuedFlags: string[]): string[] {
  const otherValued = new Set(allValuedFlags.filter((f) => f !== flag));
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    if (arg === flag) {
      const v = argv[i + 1];
      if (v !== undefined) {
        out.push(v);
        i++;
      }
    } else if (arg.startsWith(`${flag}=`)) {
      out.push(arg.slice(flag.length + 1));
    } else if (otherValued.has(arg)) {
      i++;
    }
  }
  return out;
}
