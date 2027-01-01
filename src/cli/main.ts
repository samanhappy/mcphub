import { CliApiError, CliUsageError } from './errors.js';
import { GlobalFlags } from './context.js';
import { isSubcommandValueFlag, parseGlobalFlags } from './parse-args.js';
import { printError, printLine, printWarn } from './output.js';
import { printHelp, printVersion } from './help.js';

export type CommandHandler = (args: string[], globals: GlobalFlags) => Promise<void>;

interface CommandModule {
  run?: CommandHandler;
  logout?: CommandHandler;
}

const SUBCOMMAND_LOADERS: Record<string, () => Promise<CommandModule>> = {
  'encrypt-secrets': () => import('./commands/encrypt-secrets.js'),
  login: () => import('./commands/login.js'),
  logout: () => import('./commands/login.js'),
  config: () => import('./commands/config.js'),
  servers: () => import('./commands/servers.js'),
  groups: () => import('./commands/groups.js'),
  keys: () => import('./commands/keys.js'),
  tools: () => import('./commands/tools.js'),
  call: () => import('./commands/call.js'),
  export: () => import('./commands/export.js'),
  discover: () => import('./commands/discover.js'),
  install: () => import('./commands/install.js'),
  cache: () => import('./commands/cache.js'),
};

let handlesBrokenPipe = false;

// A reader such as `head` can close stdout while rows are still being written.
// Node reports that as an EPIPE error event, and an unhandled one ends the
// process with a stack trace.
function exitOnBrokenPipe(): void {
  if (handlesBrokenPipe) return;
  handlesBrokenPipe = true;
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit();
    throw error;
  });
}

export async function runCli(argv: string[]): Promise<void> {
  exitOnBrokenPipe();
  const { globalFlags, rest } = parseGlobalFlags(argv);
  const command = rest.shift();

  try {
    if (!command || command === 'help' || command === '--help' || command === '-h') {
      printHelp(rest[0]);
      return;
    }
    if (command === '--version' || command === '-v') {
      printVersion();
      return;
    }

    const loader = SUBCOMMAND_LOADERS[command];
    if (!loader) {
      throw new CliUsageError(`Unknown command: ${command}. Run \`mcphub --help\` for a list.`);
    }
    // `mcphub <command> --help` prints that command's help instead of running
    // it. The help scan stops at `--`.
    if (wantsHelp(command, rest)) {
      printHelp(command);
      return;
    }

    const mod = await loader();
    const handler = command === 'logout' ? mod.logout : mod.run;
    if (!handler) {
      throw new CliUsageError(`Command not implemented: ${command}`);
    }
    await handler(rest, globalFlags);
  } catch (err) {
    handleTopLevelError(err, globalFlags);
  }
}

function wantsHelp(command: string, args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return false;
    if (arg === '--help' || arg === '-h') return true;
    // Skip the value of a flag such as `servers add --arg`, which may itself
    // be `--help` for a wrapped CLI.
    if (isSubcommandValueFlag(command, args[0], arg)) i++;
  }
  return false;
}

function handleTopLevelError(err: unknown, globals: GlobalFlags): void {
  if (err instanceof CliUsageError) {
    printError(err.message);
    process.exitCode = 1;
    return;
  }
  if (err instanceof CliApiError) {
    printError(`API error (${err.status}): ${err.message}`);
    if (err.requiresLogin) {
      printWarn('Hint: run `mcphub login` to refresh your token.');
    }
    if (globals.debug && err.body !== undefined) {
      printLine(typeof err.body === 'string' ? err.body : JSON.stringify(err.body, null, 2));
    }
    process.exitCode = 2;
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  printError(`Unexpected error: ${message}`);
  if (globals.debug && err instanceof Error && err.stack) {
    printLine(err.stack);
  }
  process.exitCode = 1;
}

// Self-run when invoked directly (`tsx src/cli/main.ts ...` or
// `node dist/cli/main.js ...`). bin/cli.js also imports runCli explicitly, so
// the dispatcher works in both modes.
import { fileURLToPath as toPath } from 'node:url';
import process from 'node:process';

const invokedDirectly =
  process.argv[1] !== undefined &&
  (process.argv[1] === toPath(import.meta.url) ||
    process.argv[1].endsWith('/cli/main.ts') ||
    process.argv[1].endsWith('/cli/main.js'));

if (invokedDirectly) {
  void runCli(process.argv.slice(2));
}
