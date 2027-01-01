import { execFile, spawn } from 'child_process';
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
  let response: unknown;
  let homeDir: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        if (raw) bodies.push(JSON.parse(raw));
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET' && req.url === '/api/groups') {
          res.end(JSON.stringify({ success: true, data: [{ id: 'g1', name: 'dev' }] }));
          return;
        }
        res.end(JSON.stringify(response));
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
    response = { success: true, data: {} };
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-cli-main-'));
  });

  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  const cliEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, 'config'),
    XDG_DATA_HOME: path.join(homeDir, 'data'),
    MCPHUB_URL: baseUrl,
    MCPHUB_TOKEN: 'test-token',
    MCPHUB_TOKEN_KIND: undefined,
    NO_COLOR: '1',
  });

  const runCli = (args: string[]): Promise<CliResult> =>
    new Promise((resolve) => {
      execFile(
        tsxBin,
        [mainPath, ...args],
        { cwd: projectRoot, env: cliEnv() },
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

  it('writes the settings from the export response to --out', async () => {
    const settings = { mcpServers: { demo: { command: 'demo' } }, groups: [], users: [] };
    response = { success: true, data: settings };
    const backup = path.join(homeDir, 'backup.json');

    const result = await runCli(['export', '--out', backup]);

    expect(result.code).toBe(0);
    expect(JSON.parse(fs.readFileSync(backup, 'utf8'))).toEqual(settings);
  }, 30000);

  it.each([
    { success: true, data: {} },
    { success: true, data: { mcpServers: [] } },
    { success: false, data: { mcpServers: {} } },
  ])(
    'preserves an existing export on an invalid response: %j',
    async (invalid) => {
      const backup = path.join(homeDir, 'backup.json');
      const previous = '{"mcpServers":{}}';
      fs.writeFileSync(backup, previous);
      response = invalid;

      const result = await runCli(['export', '--out', backup]);

      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Invalid settings export');
      expect(fs.readFileSync(backup, 'utf8')).toBe(previous);
    },
    30000,
  );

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

  it.each([
    ['remove', 'DELETE /api/servers/foo'],
    ['toggle', 'POST /api/servers/foo/toggle'],
    ['reload', 'POST /api/servers/foo/reload'],
    ['reinstall', 'POST /api/servers/foo/reinstall'],
  ])(
    'prints only the API response for servers %s --json',
    async (command, request) => {
      response = { success: true, message: 'Server updated' };
      const args = command === 'toggle' ? ['foo', '--off'] : ['foo'];
      const result = await runCli(['servers', command, ...args, '--json']);

      expect(result.code).toBe(0);
      expect(requests).toEqual([request]);
      if (command === 'toggle') expect(bodies).toEqual([{ enabled: false }]);
      expect(JSON.parse(result.stdout)).toEqual(response);
    },
    30000,
  );

  it.each([
    {
      command: 'remove',
      request: 'DELETE /api/groups/g1',
      response: { success: true, message: 'Group deleted successfully' },
    },
    {
      command: 'add-server',
      request: 'POST /api/groups/g1/servers',
      response: {
        success: true,
        data: { id: 'g1', name: 'dev', servers: ['foo'] },
        message: 'Server added to group successfully',
      },
    },
    {
      command: 'remove-server',
      request: 'DELETE /api/groups/g1/servers/foo',
      response: {
        success: true,
        data: { id: 'g1', name: 'dev', servers: [] },
        message: 'Server removed from group successfully',
      },
    },
  ])(
    'prints only the final API response for --json groups $command',
    async ({ command, request, response: groupResponse }) => {
      response = groupResponse;
      const args = command === 'remove' ? ['dev'] : ['dev', 'foo'];
      const result = await runCli(['--json', 'groups', command, ...args]);

      expect(result.code).toBe(0);
      expect(requests).toEqual(['GET /api/groups', request]);
      expect(JSON.parse(result.stdout)).toEqual(response);
    },
    30000,
  );

  it('prints only the API response for keys delete --json', async () => {
    response = { success: true, message: 'Bearer key deleted successfully' };
    const result = await runCli(['keys', 'delete', 'k1', '--json']);

    expect(result.code).toBe(0);
    expect(requests).toEqual(['DELETE /api/auth/keys/k1']);
    expect(JSON.parse(result.stdout)).toEqual(response);
  }, 30000);

  it('keeps human-readable confirmations without --json', async () => {
    response = { success: true, message: 'Reinstall scheduled' };
    const reinstall = await runCli(['servers', 'reinstall', 'foo']);
    expect(reinstall.code).toBe(0);
    expect(reinstall.stdout.trim()).toBe('Reinstall scheduled');

    const remove = await runCli(['groups', 'remove-server', 'dev', 'foo']);
    expect(remove.code).toBe(0);
    expect(remove.stdout.trim()).toBe('Removed "foo" from group "dev".');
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
    response = { success: true, data: { mcpServers: {} } };
    const result = await runCli(['export', '--', '--help']);

    expect(requests).toEqual(['GET /api/mcp-settings/export']);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('mcphub export [--out <path>]');
    expect(JSON.parse(result.stdout)).toEqual({ mcpServers: {} });
  }, 30000);

  it('exits quietly when stdout is closed before the output ends, as `| head` does', async () => {
    // More rows than a pipe buffers, so the CLI is still writing when the reader leaves.
    response = {
      success: true,
      data: Array.from({ length: 5000 }, (_, i) => ({ name: `server-${i}`, status: 'connected' })),
    };

    const result = await new Promise<CliResult>((resolve) => {
      const child = spawn(tsxBin, [mainPath, 'servers', 'list'], {
        cwd: projectRoot,
        env: cliEnv(),
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.stdout.once('data', () => child.stdout.destroy());
      child.on('close', (code) => resolve({ code: code ?? 1, stdout: '', stderr }));
    });

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
  }, 30000);
});
