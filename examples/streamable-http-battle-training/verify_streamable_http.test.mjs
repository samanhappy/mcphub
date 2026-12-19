import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { parseMcpPayload, runSmoke } from './verify_streamable_http.mjs';

test('parseMcpPayload handles JSON and SSE payloads', () => {
  assert.deepEqual(parseMcpPayload('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 'application/json'), {
    jsonrpc: '2.0',
    id: 1,
    result: { ok: true },
  });

  const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n';
  assert.deepEqual(parseMcpPayload(sse, 'text/event-stream'), {
    jsonrpc: '2.0',
    id: 2,
    result: { tools: [] },
  });
});

test('runSmoke completes initialize, notifications/initialized, tools/list, and tools/call', async () => {
  const seenMethods = [];
  const seenSessions = [];

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      seenMethods.push(msg.method);
      seenSessions.push(req.headers['mcp-session-id'] || null);

      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'mcp-session-id': 'sess-smoke-1',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'mock-battle-training', version: '1.0.0' },
              capabilities: { tools: {} },
            },
          }),
        );
        return;
      }

      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }

      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: [{ name: 'get_leaderboard' }, { name: 'get_rules' }] },
          })}\n\n`,
        );
        return;
      }

      if (msg.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: '{"leaders":[]}' }] },
          }),
        );
        return;
      }

      res.writeHead(400);
      res.end('unexpected method');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const summary = await runSmoke(`http://127.0.0.1:${port}/mcp`);
    assert.deepEqual(seenMethods, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
    assert.deepEqual(seenSessions, [null, 'sess-smoke-1', 'sess-smoke-1', 'sess-smoke-1']);
    assert.equal(summary.toolCount, 2);
    assert.equal(summary.sampleCall.tool, 'get_leaderboard');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
