import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// bin/cli.js is what `mcphub` runs from the published package. Run a copy of
// bin/ against stub dist entry points so the test sees which path the real
// routing picks without building or starting anything.
const projectRoot = path.resolve(__dirname, '../..');

const CLI_STUB = `export async function runCli(argv) {
  console.log('RUN_CLI ' + JSON.stringify(argv));
}
`;
const SERVER_STUB = `console.log('SERVER');\n`;

describe('bin/cli.js routing', () => {
  let packageRoot: string;

  beforeAll(() => {
    packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-bin-routing-'));
    fs.cpSync(path.join(projectRoot, 'bin'), path.join(packageRoot, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@samanhappy/mcphub', type: 'module' }),
    );
    fs.mkdirSync(path.join(packageRoot, 'dist', 'cli'), { recursive: true });
    fs.writeFileSync(path.join(packageRoot, 'dist', 'cli', 'main.js'), CLI_STUB);
    fs.writeFileSync(path.join(packageRoot, 'dist', 'index.js'), SERVER_STUB);
  });

  afterAll(() => {
    fs.rmSync(packageRoot, { recursive: true, force: true });
  });

  const run = (args: string[]): string =>
    execFileSync(process.execPath, [path.join(packageRoot, 'bin', 'cli.js'), ...args], {
      cwd: packageRoot,
      env: { ...process.env, DEBUG: undefined },
      encoding: 'utf8',
    });

  const expectCli = (args: string[]) => {
    const output = run(args);
    expect(output).toBe(`RUN_CLI ${JSON.stringify(args)}\n`);
  };

  const expectServer = (args: string[]) => {
    const output = run(args);
    expect(output).toContain('Starting MCPHub server...');
    expect(output).toContain('SERVER');
    expect(output).not.toContain('RUN_CLI');
  };

  it('routes every subcommand registered in src/cli/main.ts to the CLI', () => {
    const mainSource = fs.readFileSync(path.join(projectRoot, 'src', 'cli', 'main.ts'), 'utf8');
    const block = mainSource.match(/SUBCOMMAND_LOADERS[^{]*\{([\s\S]*?)\n\};/);
    expect(block).not.toBeNull();
    const commands = [...block![1].matchAll(/^\s*([a-z-]+):/gm)].map((m) => m[1]);
    expect(commands).toContain('cache');

    for (const command of commands) {
      expectCli([command]);
    }
  });

  // bin/cli-routing.js keeps its own copy of the global-flag sets so the
  // published binary can route without loading dist. A flag added to
  // parse-args.ts but not there would send `mcphub --flag x <cmd>` to the server.
  it('skips every global flag declared in src/cli/parse-args.ts', () => {
    const readSet = (file: string, name: string): string[] => {
      const source = fs.readFileSync(path.join(projectRoot, file), 'utf8');
      const match = source.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`));
      expect(match).not.toBeNull();
      return [...match![1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    };

    const booleanGlobals = readSet('src/cli/parse-args.ts', 'BOOLEAN_GLOBALS');
    const valuedGlobals = readSet('src/cli/parse-args.ts', 'VALUED_GLOBALS');
    expect(booleanGlobals).toContain('--json');
    expect(valuedGlobals).toContain('--profile');
    expect(readSet('bin/cli-routing.js', 'BOOLEAN_GLOBALS')).toEqual(booleanGlobals);
    expect(readSet('bin/cli-routing.js', 'VALUED_GLOBALS')).toEqual(valuedGlobals);

    for (const flag of booleanGlobals) {
      expectCli([flag, 'servers', 'list']);
    }
    for (const flag of valuedGlobals) {
      expectCli([flag, 'value', 'servers', 'list']);
    }
  });

  it('routes `cache clear` to the CLI', () => {
    expectCli(['cache', 'clear']);
  });

  it('routes commands that follow boolean global flags to the CLI', () => {
    expectCli(['--json', 'servers', 'list']);
    expectCli(['--debug', '--bearer', 'tools', 'list']);
  });

  it('routes commands that follow valued global flags to the CLI', () => {
    expectCli(['--profile', 'prod', 'tools', 'list']);
    expectCli(['--url', 'http://localhost:3000', '--token', 't', 'servers', 'list']);
    expectCli(['--url=http://localhost:3000', 'servers', 'list']);
    expectCli(['--json=true', '--version']);
  });

  it('keeps help and version flags on the CLI', () => {
    expectCli(['--help']);
    expectCli(['-v']);
  });

  it('starts the server with no arguments', () => {
    expectServer([]);
  });

  it('starts the server for an unknown first argument', () => {
    expectServer(['serve']);
    expectServer(['--json', 'serve']);
  });

  it('does not treat a valued flag value as the command', () => {
    expectServer(['--profile', 'servers']);
  });
});
