// Decides whether `mcphub <argv>` goes to the CLI dispatcher in
// dist/cli/main.js or to the legacy server bootstrap. Kept in its own module so
// tests can import it without starting anything.

// Subcommands and top-level flags handled by the CLI dispatcher. Keep in sync
// with SUBCOMMAND_LOADERS and the help/version handling in src/cli/main.ts.
export const CLI_COMMANDS = new Set([
  'encrypt-secrets',
  'login',
  'logout',
  'config',
  'servers',
  'groups',
  'keys',
  'tools',
  'call',
  'export',
  'discover',
  'install',
  'cache',
  'help',
  '--help',
  '-h',
  '--version',
  '-v',
]);

// Global flags accepted before the subcommand. Must match the sets in
// src/cli/parse-args.ts; tests/utils/cliRouting.test.ts checks this.
const BOOLEAN_GLOBALS = new Set(['--bearer', '--json', '--debug']);
const VALUED_GLOBALS = new Set(['--url', '--token', '--profile']);

// Returns the first argument that is not a global flag (or a global flag's
// value), or undefined when there is none.
export function firstCommandToken(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (BOOLEAN_GLOBALS.has(arg)) {
      continue;
    }
    if (VALUED_GLOBALS.has(arg)) {
      i++;
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0 && arg.startsWith('--')) {
      const name = arg.slice(0, eqIdx);
      if (BOOLEAN_GLOBALS.has(name) || VALUED_GLOBALS.has(name)) {
        continue;
      }
    }
    return arg;
  }
  return undefined;
}

// No args, or anything that is not a known command, falls through to the
// server bootstrap so `npx @samanhappy/mcphub` keeps working exactly as before.
export function isCliInvocation(argv) {
  const command = firstCommandToken(argv);
  return command !== undefined && CLI_COMMANDS.has(command);
}
