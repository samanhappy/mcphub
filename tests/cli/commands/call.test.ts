import * as call from '../../../src/cli/commands/call.js';
import { ApiClient } from '../../../src/cli/http.js';

function makeClient(response: unknown) {
  const calls: Array<{ method: string; url: string; body: any }> = [];
  const fetchImpl = (async (url: any, init: any) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (body?.method === 'tools/call') {
      calls.push({ method: init.method, url: String(url), body: { ...body, id: 1 } });
      return Response.json({ ...(response as object), id: body.id });
    }
    if (body?.method === 'initialize') {
      return Response.json(
        {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'test', version: '1.0.0' },
          },
        },
        { headers: { 'mcp-session-id': 'test-session' } },
      );
    }
    return new Response(null, { status: init.method === 'GET' ? 405 : 202 });
  }) as unknown as typeof fetch;
  return { client: new ApiClient({ baseUrl: 'http://hub.test', token: 't', fetchImpl }), calls };
}

async function callOutput(result: unknown, json = false) {
  const { client } = makeClient({ jsonrpc: '2.0', id: 1, result });
  const stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await call.run(['stock'], { json }, { client });
    return stdout.mock.calls.map(([chunk]) => chunk).join('');
  } finally {
    stdout.mockRestore();
  }
}

describe('call command', () => {
  // The command reports a failed call through process.exitCode; keep it from Jest's own.
  const originalExitCode = process.exitCode;
  beforeEach(() => {
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = originalExitCode;
  });

  const failed = { content: [{ type: 'text', text: 'boom' }], isError: true };
  it.each([
    ['a failed tool', { result: failed }, {}, 1],
    ['a failed tool with --json', { result: failed }, { json: true }, 1],
    ['an MCP error with --json', { error: { code: -32602, message: 'x' } }, { json: true }, 1],
    ['a successful tool', { result: { ...failed, isError: false } }, {}, undefined],
    ['a successful tool with --json', { result: { content: [] } }, { json: true }, undefined],
  ])('sets the exit code after %s', async (_label, response, globals, exitCode) => {
    const { client } = makeClient({ jsonrpc: '2.0', id: 1, ...response });
    await call.run(['echo'], globals, { client });
    expect(process.exitCode).toBe(exitCode);
  });

  it('prints structured content when the tool returns no content blocks', async () => {
    const structuredContent = { available: 3, locations: ['A', 'B'] };
    const output = await callOutput({ content: [], structuredContent });
    expect(JSON.parse(output)).toEqual(structuredContent);
  });

  it('does not repeat structured content alongside a text summary', async () => {
    const output = await callOutput({
      content: [{ type: 'text', text: '3 available' }],
      structuredContent: { available: 3 },
    });
    expect(output).toBe('3 available\n');
  });

  it('keeps an empty tool result silent', async () => {
    expect(await callOutput({ content: [] })).toBe('');
  });

  it('preserves the complete JSON-RPC response with --json', async () => {
    const result = { content: [], structuredContent: { available: 3 } };
    expect(JSON.parse(await callOutput(result, true))).toEqual({ jsonrpc: '2.0', id: 1, result });
  });

  it('defaults to /mcp/$smart and builds tools/call JSON-RPC body', async () => {
    const { client, calls } = makeClient({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'hi' }] },
    });
    await call.run(['echo', 'msg=hello', 'n=5'], {}, { client });
    expect(calls[0].url).toBe('http://hub.test/mcp/%24smart');
    expect(calls[0].body).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'echo', arguments: { msg: 'hello', n: 5 } },
    });
  });

  it('--group routes to /mcp/<group>', async () => {
    const { client, calls } = makeClient({ jsonrpc: '2.0', id: 1, result: { content: [] } });
    await call.run(['echo', '--group', 'dev'], {}, { client });
    expect(calls[0].url).toBe('http://hub.test/mcp/dev');
  });

  it('--server routes to /mcp/<server> (same wire surface as --group)', async () => {
    const { client, calls } = makeClient({ jsonrpc: '2.0', id: 1, result: { content: [] } });
    await call.run(['echo', '--server', 'fetch'], {}, { client });
    expect(calls[0].url).toBe('http://hub.test/mcp/fetch');
  });

  it('--server wins over --group when both are present', async () => {
    const { client, calls } = makeClient({ jsonrpc: '2.0', id: 1, result: { content: [] } });
    await call.run(['echo', '--group', 'dev', '--server', 'fetch'], {}, { client });
    expect(calls[0].url).toBe('http://hub.test/mcp/fetch');
  });

  it('--smart wins over --group', async () => {
    const { client, calls } = makeClient({ jsonrpc: '2.0', id: 1, result: { content: [] } });
    await call.run(['echo', '--group', 'dev', '--smart'], {}, { client });
    expect(calls[0].url).toBe('http://hub.test/mcp/%24smart');
  });

  it('--params-json overrides positional args', async () => {
    const { client, calls } = makeClient({ jsonrpc: '2.0', id: 1, result: { content: [] } });
    await call.run(['echo', 'ignored=1', '--params-json', '{"deep":{"v":1}}'], {}, { client });
    expect(calls[0].body.params.arguments).toEqual({ deep: { v: 1 } });
  });

  it('sends the numbers in --params-json that would be rounded as strings', async () => {
    const { client, calls } = makeClient({ jsonrpc: '2.0', id: 1, result: { content: [] } });
    const params = '{"ids":[1234567890123456789,42]}';
    await call.run(['echo', '--params-json', params], {}, { client });
    expect(calls[0].body.params.arguments).toEqual({ ids: ['1234567890123456789', 42] });
  });

  it.each([['--params-json', ''], ['--params-json=']])(
    'rejects an empty --params-json value before calling the tool (%j)',
    async (...args) => {
      const { client, calls } = makeClient({ jsonrpc: '2.0', id: 1, result: { content: [] } });
      await expect(call.run(['echo', 'msg=fallback', ...args], {}, { client })).rejects.toThrow(
        /--params-json is not valid JSON/,
      );
      expect(calls).toHaveLength(0);
    },
  );

  it('rejects malformed positional arguments before calling the tool', async () => {
    const { client, calls } = makeClient({ jsonrpc: '2.0', id: 1, result: { content: [] } });
    await expect(call.run(['echo', 'msg', 'hello'], {}, { client })).rejects.toThrow(
      /Tool arguments must use key=value/,
    );
    expect(calls).toHaveLength(0);
  });

  it('throws CliUsageError on MCP error response', async () => {
    const { client } = makeClient({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32601, message: 'Method not found' },
    });
    await expect(call.run(['nosuch'], {}, { client })).rejects.toThrow(/MCP error -32601/);
  });

  it('missing tool name throws usage error', async () => {
    const { client } = makeClient({});
    await expect(call.run([], {}, { client })).rejects.toThrow(/Usage: mcphub call/);
  });

  it('--no-coerce keeps string values', async () => {
    const { client, calls } = makeClient({ jsonrpc: '2.0', id: 1, result: { content: [] } });
    await call.run(['echo', 'n=42', '--no-coerce'], {}, { client });
    expect(calls[0].body.params.arguments).toEqual({ n: '42' });
  });

  it('rejects non-object --params-json values', async () => {
    const { client } = makeClient({});
    for (const raw of ['[]', 'null', '42', '"hello"']) {
      await expect(call.run(['echo', '--params-json', raw], {}, { client })).rejects.toThrow(
        /--params-json must be a JSON object/,
      );
    }
  });
});
