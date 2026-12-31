import { ApiClient } from '../http.js';
import { CliUsageError } from '../errors.js';
import { GlobalFlags, buildClient, resolveTarget } from '../context.js';
import { extractFlags } from '../parse-args.js';
import { green, printJson, printLine, printTable } from '../output.js';
import type { BearerKey, BearerKeyAccessType } from '../../types/index.js';

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  message?: string;
}

const VALID_ACCESS_TYPES: BearerKeyAccessType[] = [
  'all',
  'groups',
  'servers',
  'custom',
  'exclude',
];

const SCOPE_FLAG_ACCESS_TYPES: Array<[string, BearerKeyAccessType[]]> = [
  ['--groups', ['groups', 'custom']],
  ['--servers', ['servers', 'custom']],
  ['--exclude-groups', ['exclude']],
  ['--exclude-servers', ['exclude']],
];

export interface KeysDeps {
  client?: ApiClient;
}

export async function run(
  args: string[],
  globals: GlobalFlags,
  deps: KeysDeps = {},
): Promise<void> {
  const sub = args.shift();
  const client = deps.client ?? buildClient(resolveTarget(globals));
  switch (sub) {
    case undefined:
    case 'list':
      return list(client, globals);
    case 'create':
      return create(client, args, globals);
    case 'delete':
      return remove(client, args, globals);
    default:
      throw new CliUsageError(`Unknown keys subcommand: ${sub}`);
  }
}

async function list(client: ApiClient, globals: GlobalFlags): Promise<void> {
  const res = await client.get<ApiResponse<BearerKey[]>>('/api/auth/keys');
  const keys = res.data ?? [];
  if (globals.json) {
    printJson(keys);
    return;
  }
  printTable(
    keys.map((k) => ({
      id: k.id,
      name: k.name,
      enabled: k.enabled ? 'yes' : 'no',
      accessType: k.accessType,
      token: k.token ?? '',
    })),
    ['id', 'name', 'enabled', 'accessType', 'token'],
  );
}

async function create(client: ApiClient, args: string[], globals: GlobalFlags): Promise<void> {
  const { positional, flags } = extractFlags(args, {
    valued: [
      '--name',
      '--access-type',
      '--groups',
      '--servers',
      '--exclude-groups',
      '--exclude-servers',
    ],
    boolean: ['--disabled'],
  });
  const name = flags['--name'] as string | undefined;
  if (!name) {
    throw new CliUsageError(
      'Usage: mcphub keys create --name <n> [--access-type all|groups|servers|custom|exclude] [--groups a,b] [--servers x,y] [--exclude-groups a,b] [--exclude-servers x,y]',
    );
  }
  // Everything the command does not know ends up here. Ignoring it is unsafe:
  // `keys create --name ci --group dev` (for --groups) would create a key with
  // access to every server.
  if (positional.length > 0) {
    throw new CliUsageError(
      `Unexpected argument for keys create: ${positional[0]}. Run \`mcphub keys --help\` for the options.`,
    );
  }
  const accessType = (flags['--access-type'] as BearerKeyAccessType | undefined) ?? 'all';
  if (!VALID_ACCESS_TYPES.includes(accessType)) {
    throw new CliUsageError(
      `Invalid --access-type: ${accessType}. Expected one of ${VALID_ACCESS_TYPES.join(', ')}`,
    );
  }
  // The scope lists are only sent for the access types that use them. Reject a
  // list the chosen type would drop, so `keys create --name ci --groups dev`
  // does not silently create a key with access to every server.
  for (const [flag, types] of SCOPE_FLAG_ACCESS_TYPES) {
    if (flags[flag] !== undefined && !types.includes(accessType)) {
      throw new CliUsageError(
        `${flag} only applies with --access-type ${types.join(' or ')} (got: ${accessType})`,
      );
    }
  }
  const body: Partial<BearerKey> = {
    name,
    enabled: !flags['--disabled'],
    accessType,
  };
  if (accessType === 'groups' || accessType === 'custom') {
    if (flags['--groups']) body.allowedGroups = splitCsv(flags['--groups'] as string);
  }
  if (accessType === 'servers' || accessType === 'custom') {
    if (flags['--servers']) body.allowedServers = splitCsv(flags['--servers'] as string);
  }
  if (accessType === 'exclude') {
    if (flags['--exclude-groups'])
      body.excludedGroups = splitCsv(flags['--exclude-groups'] as string);
    if (flags['--exclude-servers'])
      body.excludedServers = splitCsv(flags['--exclude-servers'] as string);
  }

  const res = await client.post<ApiResponse<BearerKey>>('/api/auth/keys', body);
  if (globals.json) {
    printJson(res.data);
    return;
  }
  printLine(green(`Created key "${name}" (id: ${res.data?.id ?? 'unknown'}).`));
  if (res.data?.token) {
    // The server generates the token. Print it once so the caller can store it.
    printLine(`Token: ${res.data.token}`);
  }
}

async function remove(client: ApiClient, args: string[], globals: GlobalFlags): Promise<void> {
  const id = args[0];
  if (!id) throw new CliUsageError('Usage: mcphub keys delete <id>');
  const res = await client.delete(`/api/auth/keys/${encodeURIComponent(id)}`);
  if (globals.json) return printJson(res);
  printLine(green(`Deleted key ${id}.`));
}

function splitCsv(s: string): string[] {
  return s
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
}
