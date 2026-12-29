import fs from 'node:fs';
import { ApiClient } from '../http.js';
import { CliUsageError } from '../errors.js';
import { GlobalFlags, buildClient, resolveTarget } from '../context.js';
import { extractFlags } from '../parse-args.js';
import { green, printLine } from '../output.js';

export interface ExportDeps {
  client?: ApiClient;
  fs?: Pick<typeof fs, 'writeFileSync'>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function run(
  args: string[],
  globals: GlobalFlags,
  deps: ExportDeps = {},
): Promise<void> {
  const { flags } = extractFlags(args, { valued: ['--out'] });
  const client = deps.client ?? buildClient(resolveTarget(globals));
  const response = await client.get<unknown>('/api/mcp-settings/export');
  // The hub wraps the settings in { success, data }. Also accept a direct settings object.
  let settings = response;
  if (isRecord(response) && 'success' in response) {
    settings = response.success === true ? response.data : undefined;
  }
  if (!isRecord(settings) || !isRecord(settings.mcpServers)) {
    throw new CliUsageError('Invalid settings export: expected an mcpServers object.');
  }
  const json = JSON.stringify(settings, null, 2);
  const outPath = flags['--out'] as string | undefined;
  if (outPath) {
    (deps.fs ?? fs).writeFileSync(outPath, json);
    printLine(green(`Wrote ${outPath}`));
    return;
  }
  // Use printLine so the trailing newline is consistent with the rest of CLI
  // output (and so --json behavior is predictable when piped).
  printLine(json);
}
