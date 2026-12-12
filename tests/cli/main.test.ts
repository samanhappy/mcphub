import { execFile } from 'child_process';
import fs from 'fs';
import http from 'http';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

// main.ts reads import.meta, which the Jest CommonJS transform cannot parse, so
// the dispatcher is exercised as a real process, as the published bin runs it.
const projectRoot = path.resolve(__dirname, '../..');
const tsxBin = path.join(projectRoot, 'node_modules', '.bin', 'tsx');
const mainPath = path.join(projectRoot, 'src', 'cli', 'main.ts');

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

describe('mcphub CLI dispatcher', () => {
  let server: http.Server;
  let baseUrl: string;
  let requests: string[];
  let bodies: unknown[];
  let homeDir: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        if (raw) bodies.push(JSON.parse(raw));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data: {} }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    requests = [];
    bodies = [];
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-cli-main-'));
  });

  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  const runCli = (args: string[]): Promise<CliResult> =>
    new Promise((resolve) => {
      execFile(
        tsxBin,
        [mainPath, ...args],
        {
          cwd: projectRoot,
          env: {
            ...process.env,
            HOME: homeDir,
            XDG_CONFIG_HOME: path.join(homeDir, 'config'),
            XDG_DATA_HOME: path.join(homeDir, 'data'),
            MCPHUB_URL: baseUrl,
            MCPHUB_TOKEN: 'test-token',
            MCPHUB_TOKEN_KIND: undefined,
            NO_COLOR: '1',
          },
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          resolve({ code, stdout, stderr });
        },
      );
    });

  it('prints export help for `export --help` without exporting the settings', async () => {
    const result = await runCli(['export', '--help']);

    expect(requests).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('mcphub export [--out <path>]');
    expect(result.stderr).toBe('');
  }, 30000);

  it('prints call help for `call -h` instead of calling a tool named "-h"', async () => {
    const result = await runCli(['call', '-h']);

    expect(requests).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('mcphub call <tool>');
  }, 30000);

  it('prints servers help for `servers list --help` instead of listing servers', async () => {
    const result = await runCli(['servers', 'list', '--help']);

    expect(requests).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('mcphub servers <subcommand>');
    expect(result.stderr).toBe('');
  }, 30000);

  // `--arg` is opaque for `servers add`: its value may be a wrapped CLI's own
  // flag, `--help` included, so it must not be read as a help request.
  it.each([['--help'], ['-h']])(
    'adds the server when %s is the value of `servers add --arg`',
    async (helpFlag) => {
      const result = await runCli([
        'servers',
        'add',
        'x',
        '--type',
        'stdio',
        '--command',
        'npx',
        '--arg',
        helpFlag,
      ]);

      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain('mcphub servers <subcommand>');
      expect(requests).toEqual(['POST /api/servers']);
      expect(bodies).toEqual([
        { name: 'x', config: expect.objectContaining({ command: 'npx', args: [helpFlag] }) },
      ]);
    },
    30000,
  );

  it('still prints servers help for `servers add x --arg foo --help`', async () => {
    const result = await runCli(['servers', 'add', 'x', '--arg', 'foo', '--help']);

    expect(requests).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('mcphub servers <subcommand>');
  }, 30000);

  it('still runs the command when the help flag only appears after `--`', async () => {
    const result = await runCli(['export', '--', '--help']);

    expect(requests).toEqual(['GET /api/mcp-settings/export']);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('mcphub export [--out <path>]');
  }, 30000);
});
