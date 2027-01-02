import * as servers from '../../../src/cli/commands/servers.js';
import { ApiClient } from '../../../src/cli/http.js';

type Captured = { method: string; url: string; body?: any };

function makeClient(handler: (req: Captured) => any): { client: ApiClient; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetchImpl = (async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const captured: Captured = { method: init.method, url: String(url), body };
    calls.push(captured);
    const result = handler(captured);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(result ?? { success: true }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { client: new ApiClient({ baseUrl: 'http://hub.test', token: 't', fetchImpl }), calls };
}

describe('servers command', () => {
  it('list calls GET /api/servers and prints table', async () => {
    const { client, calls } = makeClient(() => ({
      success: true,
      data: [
        { name: 'a', status: 'connected', tools: [{}, {}], owner: 'admin', error: null },
        { name: 'b', status: 'disconnected', tools: [], owner: 'admin', error: 'oops' },
      ],
    }));
    await servers.run(['list'], {}, { client });
    expect(calls).toEqual([{ method: 'GET', url: 'http://hub.test/api/servers', body: undefined }]);
  });

  it('add --from-file POSTs the parsed JSON', async () => {
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    const fakeFs = {
      readFileSync: () =>
        JSON.stringify({ type: 'stdio', command: 'npx', args: ['-y', 'foo'] }),
    } as any;
    await servers.run(['add', 'foo', '--from-file', '/tmp/foo.json'], {}, {
      client,
      fs: fakeFs,
    });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe('http://hub.test/api/servers');
    expect(calls[0].body).toEqual({
      name: 'foo',
      config: { type: 'stdio', command: 'npx', args: ['-y', 'foo'] },
    });
  });

  it('add --from-file reads a file saved with a UTF-8 BOM', async () => {
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    const fakeFs = {
      readFileSync: () => '\uFEFF' + JSON.stringify({ type: 'stdio', command: 'npx' }),
    } as any;
    await servers.run(['add', 'foo', '--from-file', '/tmp/foo.json'], {}, { client, fs: fakeFs });
    expect(calls[0].body).toEqual({ name: 'foo', config: { type: 'stdio', command: 'npx' } });
  });

  it('add --from-file --disabled creates the server disabled', async () => {
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    const fakeFs = {
      readFileSync: () => JSON.stringify({ type: 'stdio', command: 'npx', enabled: true }),
    } as any;
    await servers.run(['add', 'foo', '--from-file', '/tmp/foo.json', '--disabled'], {}, {
      client,
      fs: fakeFs,
    });
    expect(calls[0].body.config).toMatchObject({ command: 'npx', enabled: false });
  });

  it('add inline treats --enabled=false as disabled', async () => {
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    await servers.run(['add', 'foo', '--command', 'npx', '--enabled=false'], {}, { client });
    expect(calls[0].body.config).toMatchObject({ command: 'npx', enabled: false });
  });

  it('add rejects --enabled and --disabled together', async () => {
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    await expect(
      servers.run(['add', 'foo', '--command', 'npx', '--enabled', '--disabled'], {}, { client }),
    ).rejects.toThrow(/--enabled and --disabled cannot be used together/);
    expect(calls).toEqual([]);
  });

  it('add inline collects repeated --arg and --env entries', async () => {
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    await servers.run(
      [
        'add',
        'foo',
        '--type',
        'stdio',
        '--command',
        'npx',
        '--arg',
        '-y',
        '--arg',
        'pkg',
        '--env',
        'KEY=A',
        '--env',
        'OTHER=B',
      ],
      {},
      { client },
    );
    expect(calls[0].body.config).toMatchObject({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'pkg'],
      env: { KEY: 'A', OTHER: 'B' },
      enabled: true,
    });
  });

  it('add inline sends the --url of an openapi server as its spec URL', async () => {
    const { client, calls } = makeClient(() => ({ success: true }));
    const url = 'https://petstore3.swagger.io/api/v3/openapi.json';

    await servers.run(['add', 'petstore', '--type', 'openapi', '--url', url], {}, { client });
    await servers.run(['add', 'remote', '--type', 'streamable-http', '--url', url], {}, { client });

    expect(calls[0].body).toEqual({
      name: 'petstore',
      config: { type: 'openapi', openapi: { url }, enabled: true },
    });
    expect(calls[1].body).toEqual({
      name: 'remote',
      config: { type: 'streamable-http', url, enabled: true },
    });
  });

  it('add inline preserves --arg values that look like flags', async () => {
    // Regression: collectRepeated used to skip values starting with "--", which
    // broke wrapped CLIs (`python --arg --version`). Now we consume the value
    // verbatim and advance past it.
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    await servers.run(
      [
        'add',
        'wrapped',
        '--type',
        'stdio',
        '--command',
        'python',
        '--arg',
        '--version',
        '--arg',
        '-m',
        '--arg',
        'pkg',
      ],
      {},
      { client },
    );
    expect(calls[0].body.config.args).toEqual(['--version', '-m', 'pkg']);
  });

  it('add inline does not read --arg/--env values as add flags', async () => {
    // A wrapped CLI can take its own --url, --type, --disabled, ... flags.
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    await servers.run(
      [
        'add',
        'wrapped',
        '--command',
        'mycli',
        '--arg',
        '--url',
        '--arg',
        'https://upstream.test',
        '--arg',
        '--type',
        '--arg',
        'json',
        '--arg',
        '--disabled',
        '--arg',
        '--description',
      ],
      {},
      { client },
    );
    expect(calls[0].body.config).toMatchObject({
      type: 'stdio',
      command: 'mycli',
      args: ['--url', 'https://upstream.test', '--type', 'json', '--disabled', '--description'],
      enabled: true,
    });
    expect(calls[0].body.config.url).toBeUndefined();
    expect(calls[0].body.config.description).toBeUndefined();
  });

  it('add inline takes the name after --arg and --env flags', async () => {
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    await servers.run(
      ['add', '--command', 'npx', '--arg', '-y', '--arg', 'pkg', '--env', 'KEY=A', 'fs'],
      {},
      { client },
    );
    expect(calls[0].body).toMatchObject({
      name: 'fs',
      config: { command: 'npx', args: ['-y', 'pkg'], env: { KEY: 'A' } },
    });
  });

  it('add inline does not misread --arg value "--env" or --description value "--arg" as repeated flags', async () => {
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    await servers.run(
      [
        'add',
        'wrapped',
        '--command',
        'mycli',
        '--description',
        '--arg',
        '--arg',
        '--env',
        '--arg',
        'prod',
        '--env',
        'KEY=VAL',
      ],
      {},
      { client },
    );
    expect(calls[0].body.config).toMatchObject({
      command: 'mycli',
      description: '--arg',
      args: ['--env', 'prod'],
      env: { KEY: 'VAL' },
    });
  });

  it('add inline stops collecting --arg and --env after -- while preserving -- as a flag value', async () => {
    const { client, calls } = makeClient(() => ({ success: true, data: {} }));
    await servers.run(
      [
        'add',
        'my-srv',
        '--command',
        'mycli',
        '--description',
        '--',
        '--arg',
        '--',
        '--arg',
        'keep',
        '--env',
        'KEEP=1',
        '--',
        '--arg',
        'ignored',
        '--env',
        'IGNORED=2',
      ],
      {},
      { client },
    );
    expect(calls[0].body).toMatchObject({
      name: 'my-srv',
      config: {
        command: 'mycli',
        description: '--',
        args: ['--', 'keep'],
      },
    });
    expect(calls[0].body.config.env).toEqual({ KEEP: '1' });
  });

  it('remove calls DELETE with URL-encoded name', async () => {
    const { client, calls } = makeClient(() => ({ success: true }));
    await servers.run(['remove', 'my server'], {}, { client });
    expect(calls[0]).toMatchObject({
      method: 'DELETE',
      url: 'http://hub.test/api/servers/my%20server',
    });
  });

  it('toggle --on includes enabled:true', async () => {
    const { client, calls } = makeClient(() => ({ success: true }));
    await servers.run(['toggle', 'foo', '--on'], {}, { client });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://hub.test/api/servers/foo/toggle',
      body: { enabled: true },
    });
  });

  it.each([
    ['disables an enabled server', { enabled: true }, false],
    ['disables a server without an enabled field', {}, false],
    ['enables a disabled server', { enabled: false }, true],
  ])('toggle without a flag %s', async (_name, config, expected) => {
    const { client, calls } = makeClient((req) =>
      req.method === 'GET' ? { success: true, data: { name: 'a/b', config } } : { success: true },
    );
    await servers.run(['toggle', 'a/b'], {}, { client });
    expect(calls).toEqual([
      { method: 'GET', url: 'http://hub.test/api/servers/a%2Fb', body: undefined },
      {
        method: 'POST',
        url: 'http://hub.test/api/servers/a%2Fb/toggle',
        body: { enabled: expected },
      },
    ]);
  });

  it.each([
    ['--off', false],
    ['--on=false', false],
    ['--off=false', true],
  ])('toggle %s sends the state without looking it up', async (flag, expected) => {
    const { client, calls } = makeClient(() => ({ success: true }));
    await servers.run(['toggle', 'foo', flag], {}, { client });
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ enabled: expected });
  });

  it.each([
    { args: ['foo', '--of'] },
    { args: ['--of', 'foo'] },
    { args: ['foo', '--on', 'false'] },
    { args: ['foo', 'bar', '--off'] },
    { args: ['foo', '--', '--off'] },
  ])('toggle rejects extra arguments before contacting the hub: $args', async ({ args }) => {
    const { client, calls } = makeClient(() => ({ success: true }));
    await expect(servers.run(['toggle', ...args], {}, { client })).rejects.toThrow(
      /Usage: mcphub servers toggle/,
    );
    expect(calls).toEqual([]);
  });

  it('toggle rejects --on and --off together instead of disabling the server', async () => {
    const { client, calls } = makeClient(() => ({ success: true }));
    await expect(servers.run(['toggle', 'foo', '--on', '--off'], {}, { client })).rejects.toThrow(
      /--on and --off cannot be used together/,
    );
    expect(calls).toEqual([]);
  });

  it('reload POSTs an empty body to /reload', async () => {
    const { client, calls } = makeClient(() => ({ success: true }));
    await servers.run(['reload', 'foo'], {}, { client });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://hub.test/api/servers/foo/reload',
    });
  });

  it('unknown subcommand throws', async () => {
    const { client } = makeClient(() => ({}));
    await expect(servers.run(['bogus'], {}, { client })).rejects.toThrow(/Unknown servers/);
  });
});
