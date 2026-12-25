import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as install from '../../../src/cli/commands/install.js';
import { CliApiError } from '../../../src/cli/errors.js';
import { ApiClient } from '../../../src/cli/http.js';

type Captured = { method: string; url: string; body?: any };

function makeClient(
  handler: (req: Captured) => { status?: number; body?: unknown; text?: string },
): { client: ApiClient; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetchImpl = (async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const captured: Captured = { method: init.method, url: String(url), body };
    calls.push(captured);
    const { status = 200, body: respBody, text } = handler(captured);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () =>
        text !== undefined ? text : respBody !== undefined ? JSON.stringify(respBody) : '',
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { client: new ApiClient({ baseUrl: 'http://hub.test', token: 't', fetchImpl }), calls };
}

const INSTALL_RESPONSE = {
  success: true,
  data: {
    name: 'amap-maps',
    installationType: 'npm',
    availableTypes: ['npm', 'docker'],
    mcpServers: {
      'amap-maps': {
        command: 'npx',
        args: ['-y', '@amap/mcp-server-amap'],
        env: { AMAP_MAPS_API_KEY: '<your-api-key>' },
      },
    },
    arguments: {
      AMAP_MAPS_API_KEY: { description: 'AMap API key', required: true, example: '<your-api-key>' },
    },
  },
};

describe('install command', () => {
  it('--dry-run prints snippet to stdout without writing anywhere', async () => {
    const { client: source } = makeClient(() => ({ body: INSTALL_RESPONSE }));
    const writes: string[] = [];
    const origWrite = process.stdout.write;
    (process.stdout as any).write = (chunk: any) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      await install.run(
        ['amap-maps', '--dry-run', '--env', 'AMAP_MAPS_API_KEY=abc'],
        {},
        { sourceClient: source },
      );
    } finally {
      (process.stdout as any).write = origWrite;
    }
    const json = JSON.parse(writes.join('').trim());
    expect(json.mcpServers['amap-maps'].env.AMAP_MAPS_API_KEY).toBe('abc');
  });

  it('--to hub POSTs the resolved snippet to /api/servers', async () => {
    const { client: source } = makeClient(() => ({ body: INSTALL_RESPONSE }));
    const { client: dest, calls: destCalls } = makeClient(() => ({
      body: { success: true },
    }));
    await install.run(
      ['amap-maps', '--to', 'hub', '--env', 'AMAP_MAPS_API_KEY=secret'],
      {},
      { sourceClient: source, destClient: dest },
    );
    expect(destCalls[0]).toMatchObject({
      method: 'POST',
      url: 'http://hub.test/api/servers',
    });
    expect(destCalls[0].body.name).toBe('amap-maps');
    expect(destCalls[0].body.config.command).toBe('npx');
    expect(destCalls[0].body.config.env.AMAP_MAPS_API_KEY).toBe('secret');
  });

  it('--to file merges into existing mcpServers JSON and writes atomically', async () => {
    const { client: source } = makeClient(() => ({ body: INSTALL_RESPONSE }));
    let lastWrite: { path: string; data: string } | undefined;
    let lastRename: { from: string; to: string } | undefined;
    const fakeFs = {
      existsSync: () => true,
      readFileSync: () => JSON.stringify({ mcpServers: { other: { command: 'foo' } } }),
      writeFileSync: (p: any, d: any) => {
        lastWrite = { path: String(p), data: String(d) };
      },
      renameSync: (from: any, to: any) => {
        lastRename = { from: String(from), to: String(to) };
      },
      statSync: () => ({ mode: 0o100644 }),
      chmodSync: () => {},
    } as any;
    await install.run(
      ['amap-maps', '--to', 'file', '--out', '/tmp/claude.json', '--env', 'AMAP_MAPS_API_KEY=k'],
      {},
      { sourceClient: source, fs: fakeFs },
    );
    // Write goes to a temp file, then rename to the final path.
    expect(lastWrite?.path).toMatch(/^\/tmp\/claude\.json\.tmp\./);
    expect(lastRename).toEqual({ from: lastWrite?.path, to: '/tmp/claude.json' });
    const merged = JSON.parse(lastWrite!.data);
    expect(merged.mcpServers.other).toEqual({ command: 'foo' });
    expect(merged.mcpServers['amap-maps']).toBeDefined();
  });

  const itPosix = process.platform === 'win32' ? it.skip : it;

  itPosix.each([0o600, 0o640])(
    '--to file keeps the permissions (%o) of the config it replaces',
    async (mode) => {
      const { client: source } = makeClient(() => ({ body: INSTALL_RESPONSE }));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-install-'));
      try {
        const outPath = path.join(dir, 'claude.json');
        fs.writeFileSync(outPath, JSON.stringify({ mcpServers: {} }));
        fs.chmodSync(outPath, mode);
        await install.run(
          ['amap-maps', '--to', 'file', '--out', outPath, '--env', 'AMAP_MAPS_API_KEY=k'],
          {},
          { sourceClient: source },
        );
        expect(fs.statSync(outPath).mode & 0o777).toBe(mode);
        const written = JSON.parse(fs.readFileSync(outPath, 'utf8'));
        expect(written.mcpServers['amap-maps'].env.AMAP_MAPS_API_KEY).toBe('k');
        expect(fs.readdirSync(dir)).toEqual(['claude.json']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('--to file refuses to overwrite without --force', async () => {
    const { client: source } = makeClient(() => ({ body: INSTALL_RESPONSE }));
    const fakeFs = {
      existsSync: () => true,
      readFileSync: () => JSON.stringify({ mcpServers: { 'amap-maps': { command: 'old' } } }),
      writeFileSync: () => {
        throw new Error('should not be called');
      },
      renameSync: () => {
        throw new Error('should not be called');
      },
    } as any;
    await expect(
      install.run(
        ['amap-maps', '--to', 'file', '--out', '/tmp/claude.json', '--env', 'AMAP_MAPS_API_KEY=k'],
        {},
        { sourceClient: source, fs: fakeFs },
      ),
    ).rejects.toThrow(/Pass --force/);
  });

  it('--env merges additional keys not declared by the marketplace', async () => {
    const { client: source } = makeClient(() => ({ body: INSTALL_RESPONSE }));
    const { client: dest, calls: destCalls } = makeClient(() => ({
      body: { success: true },
    }));
    await install.run(
      [
        'amap-maps',
        '--to',
        'hub',
        '--env',
        'AMAP_MAPS_API_KEY=secret',
        '--env',
        'DEBUG=1',
      ],
      {},
      { sourceClient: source, destClient: dest },
    );
    expect(destCalls[0].body.config.env).toEqual({
      AMAP_MAPS_API_KEY: 'secret',
      DEBUG: '1',
    });
  });

  it('--env before the server name is not read as the name', async () => {
    const { client: source, calls: sourceCalls } = makeClient(() => ({ body: INSTALL_RESPONSE }));
    const { client: dest, calls: destCalls } = makeClient(() => ({
      body: { success: true },
    }));
    await install.run(
      ['--env', 'AMAP_MAPS_API_KEY=secret', '--env=DEBUG=1', 'amap-maps', '--to', 'hub'],
      {},
      { sourceClient: source, destClient: dest },
    );
    expect(sourceCalls[0].url).toBe('http://hub.test/discovery/servers/amap-maps/install');
    expect(destCalls[0].body).toMatchObject({
      name: 'amap-maps',
      config: { env: { AMAP_MAPS_API_KEY: 'secret', DEBUG: '1' } },
    });
  });

  describe('hosted server', () => {
    const hosted = (snippet: Record<string, unknown>, availableTypes = ['http']) =>
      makeClient(() => ({
        body: {
          success: true,
          data: {
            name: 'hosted',
            installationType: 'http',
            availableTypes,
            mcpServers: { hosted: snippet },
            arguments: {},
          },
        },
      })).client;
    const url = 'https://example.com/mcp';
    const headers = { Authorization: 'Bearer ${HOSTED_KEY}', 'X-Team': '${TEAM}' };

    it('--to hub adds it as a streamable-http server', async () => {
      const { client: dest, calls } = makeClient(() => ({ body: { success: true } }));
      await install.run(
        ['hosted'],
        {},
        { sourceClient: hosted({ type: 'http', url }), destClient: dest },
      );
      expect(calls[0].body).toEqual({
        name: 'hosted',
        config: { type: 'streamable-http', url, enabled: true },
      });
    });

    it('--to file writes the url and the filled headers', async () => {
      const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
      const writeFileSync = jest.fn();
      const fakeFs = { existsSync: () => false, writeFileSync, renameSync: jest.fn() } as any;
      await install.run(
        ['hosted', '--to', 'file', '--out', '/tmp/c.json', '--env', 'HOSTED_KEY=k', '--env', 'TEAM=t'],
        {},
        { sourceClient: hosted({ type: 'http', url, headers }), fs: fakeFs },
      );
      const warnings = stderr.mock.calls.join('');
      stderr.mockRestore();
      expect(warnings).toBe('');
      expect(JSON.parse(writeFileSync.mock.calls[0][1])).toEqual({
        mcpServers: {
          hosted: { type: 'http', url, headers: { Authorization: 'Bearer k', 'X-Team': 't' } },
        },
      });
    });

    it.each([
      ['missing', []],
      ['empty', ['--env', 'TEAM=']],
    ])('--env fills the headers and warns about a %s value', async (_label, more) => {
      const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
      const { client: dest, calls } = makeClient(() => ({ body: { success: true } }));
      await install.run(
        ['hosted', '--env', 'HOSTED_KEY=k$&1', ...more],
        {},
        { sourceClient: hosted({ type: 'http', url, headers }), destClient: dest },
      );
      const warnings = stderr.mock.calls.join('');
      stderr.mockRestore();
      expect(warnings).toContain('Headers still contain placeholders: TEAM.');
      expect(calls[0].body.config.headers).toEqual({
        Authorization: 'Bearer k$&1',
        'X-Team': '${TEAM}',
      });
      expect(calls[0].body.config.env).toBeUndefined();
    });

    it.each([
      ['no headers', undefined],
      ['other headers', headers],
    ])('rejects an --env value that no header uses (%s)', async (_label, given) => {
      const { client: dest, calls } = makeClient(() => ({ body: { success: true } }));
      await expect(
        install.run(
          ['hosted', '--env', 'OTHER=1'],
          {},
          {
            sourceClient: hosted({ type: 'http', url, headers: given }, ['http', 'http-api-key']),
            destClient: dest,
          },
        ),
      ).rejects.toThrow(
        'No header of the "http" installation uses OTHER. Available types: http, http-api-key.',
      );
      expect(calls).toEqual([]);
    });

    it.each([
      ['an empty snippet, as older hubs send', hosted({})],
      ['no snippet', makeClient(() => ({ body: { success: true, data: {} } })).client],
    ])('--to file writes nothing when the response has %s', async (_label, sourceClient) => {
      const writeFileSync = jest.fn();
      const fakeFs = { existsSync: () => false, writeFileSync, renameSync: jest.fn() } as any;
      await expect(
        install.run(
          ['hosted', '--to', 'file', '--out', '/tmp/claude.json'],
          {},
          { sourceClient, fs: fakeFs },
        ),
      ).rejects.toThrow('Marketplace response did not include an install snippet.');
      expect(writeFileSync).not.toHaveBeenCalled();
    });
  });

  it('--yes with missing required env throws with actionable message', async () => {
    const { client: source } = makeClient(() => ({ body: INSTALL_RESPONSE }));
    await expect(
      install.run(['amap-maps', '--to', 'stdout', '--yes'], {}, { sourceClient: source }),
    ).rejects.toThrow(/Missing required env values: AMAP_MAPS_API_KEY/);
  });

  it('reports disabled discovery on the source hub (404 Not found)', async () => {
    const { client: source } = makeClient(() => ({
      status: 404,
      body: { success: false, message: 'Not found' },
    }));
    await expect(
      install.run(['amap-maps', '--to', 'stdout', '--yes'], {}, { sourceClient: source }),
    ).rejects.toThrow(/Discovery is not enabled/);
  });

  it('keeps a generic proxy 404 as an API error', async () => {
    const { client: source } = makeClient(() => ({
      status: 404,
      text: 'Not found',
    }));
    await expect(
      install.run(['amap-maps', '--to', 'stdout', '--yes'], {}, { sourceClient: source }),
    ).rejects.toBeInstanceOf(CliApiError);
  });

  it('surfaces "no <type> installation" 404 from the marketplace', async () => {
    const { client: source } = makeClient(() => ({
      status: 404,
      body: { success: false, message: "Server has no 'docker' installation method" },
    }));
    await expect(
      install.run(['amap-maps', '--type', 'docker', '--to', 'stdout', '--yes'], {}, {
        sourceClient: source,
      }),
    ).rejects.toThrow(/no 'docker' installation method/);
  });
});
