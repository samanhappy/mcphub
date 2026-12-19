#!/usr/bin/env node
/**
 * Zero-dependency smoke verifier for a Streamable HTTP MCP server configured
 * in MCPHub (defaults to the public read-only battle.training MCP endpoint).
 *
 * Works against both:
 *   - Direct upstream: https://api.battle.training/mcp
 *   - Local MCPHub proxy: http://localhost:3000/mcp (set MCP_URL)
 */

const DEFAULT_MCP_URL = process.env.MCP_URL || 'https://api.battle.training/mcp';
const PROTOCOL_VERSION = '2025-03-26';

export function parseMcpPayload(rawText, contentType = '') {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return null;
  }
  if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    if (dataLines.length === 0) {
      return null;
    }
    return JSON.parse(dataLines[dataLines.length - 1]);
  }
  return JSON.parse(trimmed);
}

export class StreamableHttpMcpClient {
  constructor(url = DEFAULT_MCP_URL, { headers = {}, fetchImpl = globalThis.fetch } = {}) {
    this.url = url;
    this.baseHeaders = { ...headers };
    this.fetchImpl = fetchImpl;
    this.sessionId = null;
    this.protocolVersion = PROTOCOL_VERSION;
    this.nextId = 1;
  }

  buildHeaders() {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': this.protocolVersion,
      ...this.baseHeaders,
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }
    return headers;
  }

  async send(method, params = {}, { notification = false } = {}) {
    const body = notification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id: this.nextId++, method, params };

    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(body),
    });

    const sid = res.headers.get('mcp-session-id');
    if (sid) {
      this.sessionId = sid;
    }

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status} on ${method}: ${text.slice(0, 200)}`);
    }
    if (notification) {
      return null;
    }
    const payload = parseMcpPayload(text, res.headers.get('content-type') || '');
    if (!payload) {
      throw new Error(`Empty MCP response for ${method}`);
    }
    if (payload.error) {
      throw new Error(`MCP error on ${method}: ${payload.error.message || JSON.stringify(payload.error)}`);
    }
    return payload.result;
  }

  async initialize() {
    const result = await this.send('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mcphub-streamable-http-smoke', version: '1.0.0' },
    });
    if (result && typeof result.protocolVersion === 'string') {
      this.protocolVersion = result.protocolVersion;
    }
    await this.send('notifications/initialized', {}, { notification: true });
    return result;
  }

  async listTools() {
    const result = await this.send('tools/list', {});
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callTool(name, args = {}) {
    return this.send('tools/call', { name, arguments: args });
  }
}

export async function runSmoke(url = DEFAULT_MCP_URL, opts = {}) {
  const client = new StreamableHttpMcpClient(url, opts);
  const init = await client.initialize();
  const tools = await client.listTools();
  const toolNames = tools.map((t) => t.name);

  let sampleCall = null;
  const preferred = ['get_leaderboard', 'list_seasons', 'get_rules'].find((t) => toolNames.includes(t));
  if (preferred) {
    sampleCall = { tool: preferred, result: await client.callTool(preferred, {}) };
  }

  return {
    url,
    serverInfo: init?.serverInfo || null,
    protocolVersion: client.protocolVersion,
    sessionId: client.sessionId,
    toolCount: toolNames.length,
    toolNames,
    sampleCall,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runSmoke()
    .then((summary) => {
      console.log(
        JSON.stringify(
          {
            ok: true,
            url: summary.url,
            serverInfo: summary.serverInfo,
            protocolVersion: summary.protocolVersion,
            toolCount: summary.toolCount,
            sampleTool: summary.sampleCall?.tool || null,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error(err.message || err);
      process.exitCode = 1;
    });
}
