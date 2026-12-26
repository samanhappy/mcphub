import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const base = 'http://127.0.0.1:3000';
async function waitFor(check, label) {
  for (let i = 0; i < 60; i++) {
    if (await check()) return;
    await sleep(500);
  }
  throw Error('Timed out waiting for ' + label);
}

await waitFor(async () => {
  const res = await fetch(base + '/health', { signal: AbortSignal.timeout(1000) }).catch(() => null);
  await res?.body?.cancel();
  return res?.status === 200;
}, '/health');

const home = await fetch(base);
assert.equal(home.status, 200);
const html = await home.text();
const asset = new URL(html.match(/src="([^"]+\.js)"/)[1], base);
assert.equal(asset.origin, base);
const js = await fetch(asset);
assert.equal(js.status, 200);
assert.match(js.headers.get('content-type'), /javascript/);
assert.ok((await js.text()).length);
console.log('Health and dashboard assets OK');

let token;
async function api(path, data, expected = 200) {
  const res = await fetch(base + '/api/' + path, {
    method: data ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token && { 'x-auth-token': token }) },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(res.status, expected, path + ' HTTP ' + res.status);
  const body = await res.json();
  assert.equal(body.success, expected < 400, path);
  return body;
}

await api('servers', undefined, 401);
token = (await api('auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD })).token;
assert.ok(token);
console.log('Management auth OK');

async function echoServer() {
  const { createInterface } = await import('node:readline');
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (id == null) return;
    let result = {};
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'probe', version: '1' } };
    } else if (method === 'tools/list') {
      result.tools = [{ name: 'echo', description: 'Echo value',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } } } }];
    } else if (method === 'tools/call' && params.name === 'echo') {
      result.content = [{ type: 'text', text: params.arguments.value }];
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
}

if (process.argv[2] === 'start') {
  await api('servers', { name: 'probe', config: {
    command: 'node', args: ['-e', '(' + echoServer.toString() + ')()'],
  } });
}
await waitFor(async () => (await api('servers')).data.some(
  server => server.name === 'probe' && server.status === 'connected',
), 'probe connected');

const key = (await api('auth/keys', {
  name: crypto.randomUUID(), enabled: true, accessType: 'all',
}, 201)).data.token;
assert.ok(key);
const version = '2025-03-26';
for (const [path, name] of [['/mcp', 'probe-echo'], ['/mcp/probe', 'echo']]) {
  const headers = {
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
  };
  async function rpc(method, params, id, expected = 200) {
    const res = await fetch(base + path, {
      method: 'POST', headers, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
    });
    assert.equal(res.status, expected, path + ' ' + method + ' HTTP ' + res.status);
    const text = await res.text();
    if (expected !== 200) return;
    const session = res.headers.get('mcp-session-id');
    if (session) headers['mcp-session-id'] = session;
    const reply = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
    assert.equal(reply.id, id);
    assert.ok(reply.result && !reply.result.isError, path + ' ' + method);
    return reply.result;
  }
  const init = { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } };
  await rpc('initialize', init, 1, 401);
  headers.Authorization = 'Bearer ' + key;
  await rpc('initialize', init, 1);
  await rpc('notifications/initialized', {}, undefined, 202);
  const { tools } = await rpc('tools/list', {}, 2);
  assert.ok(tools.some(tool => tool.name === name), name);
  const value = crypto.randomUUID();
  const result = await rpc('tools/call', { name, arguments: { value } }, 3);
  assert.equal(result.content[0].text, value);
  console.log(path, name, 'auth, discovery and echo OK');
}
