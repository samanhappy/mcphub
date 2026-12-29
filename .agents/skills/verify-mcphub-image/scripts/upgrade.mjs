import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const phase = process.argv[2];
const base = 'http://127.0.0.1:3000';
const file = '/data/upgrade-state.json';
const state = phase === 'seed' ? {} : JSON.parse(fs.readFileSync(file));
for (let i = 0; i < 60; i++) {
  const res = await fetch(base + '/readyz', { signal: AbortSignal.timeout(1000) }).catch(
    () => null,
  );
  await res?.body?.cancel();
  if (res?.ok) break;
  assert.ok(i < 59, 'Replica failed readiness');
  await sleep(500);
}
async function request(
  path,
  body,
  { method = body ? 'POST' : 'GET', status = 200, bearer = false, headers = {} } = {},
) {
  const auth = bearer
    ? { Authorization: 'Bearer ' + state.key }
    : state.jwt
      ? { 'x-auth-token': state.jwt }
      : {};
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...auth, ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(res.status, status, path + ' HTTP ' + res.status);
  const text = await res.text();
  return JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
}
const bind = (value) =>
  request('/api/credentials/personal', { values: { 'args.KEY': value } }, { method: 'PUT' });
if (phase === 'seed') {
  state.jwt = (
    await request('/api/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD })
  ).token;
  state.key = (
    await request(
      '/api/auth/keys',
      { name: 'upgrade', kind: 'system', accessType: 'all' },
      { status: 201 },
    )
  ).data.token;
  state.group = (await request('/api/groups', { name: 'upgrade-team' }, { status: 201 })).data.id;
  assert.ok(state.jwt && state.key && state.group);
  await request('/api/servers', {
    name: 'fixture',
    config: {
      type: 'openapi',
      visibility: 'public',
      openapi: { url: 'http://upstream:4000/schema' },
    },
  });
  await request('/api/servers', {
    name: 'personal',
    config: {
      type: 'stdio',
      command: 'node',
      args: ['--key={{args.KEY}}'],
      credentialTemplate: [{ target: 'args', name: 'KEY' }],
      enabled: false,
      visibility: 'public',
    },
  });
  await bind('fixture-old');
  fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
}
await request('/api/auth/user');
const groups = (await request('/api/groups')).data;
assert.ok(
  groups.some((g) => g.id === state.group && g.name === 'upgrade-team'),
  'Group identity changed',
);
async function checkBinding(suffix) {
  const credentials = (await request('/api/credentials')).data;
  const binding = credentials.find((c) => c.serverName === 'personal');
  assert.ok(
    binding?.configured && binding.valuePreviews['args.KEY'].endsWith(suffix),
    'Credential mismatch',
  );
}
await checkBinding(['rollback', 'reupgrade'].includes(phase) ? 'new' : 'old');
if (phase === 'upgrade') {
  await bind('fixture-new');
  await checkBinding('new');
}
console.log('Existing JWT, group and credential OK');
async function rpc(method, params = {}) {
  const version = '2026-07-28';
  const headers = {
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': version,
    'Mcp-Method': method,
  };
  if (params.name) headers['Mcp-Name'] = params.name;
  const reply = await request(
    '/mcp',
    {
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientInfo': { name: 'upgrade', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    },
    { bearer: true, headers },
  );
  assert.ok(reply.result && !reply.result.isError, method);
  return reply.result;
}
for (let i = 0; i < 40; i++) {
  if ((await rpc('tools/list')).tools.some((t) => t.name === 'fixture-echo')) break;
  assert.ok(i < 39, 'Tool discovery failed');
  await sleep(500);
}
await rpc('tools/call', { name: 'fixture-echo', arguments: {} });
const rest = await request(
  '/api/tools/call/fixture',
  { toolName: 'echo', arguments: {} },
  { bearer: true },
);
assert.ok(rest.success, 'REST echo failed');
console.log('Existing API key, MCP and REST OK');
