// A STDIO server with one Skill. It speaks MCP 2026-07-28, and the legacy
// handshake for clients that skip discovery. It serves the Skill only to clients
// that declare the Skills extension.
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

const extension = 'io.modelcontextprotocol/skills';
const uri = 'skill://refund/SKILL.md';
const text = '---\nname: refund\ndescription: Refund rules\n---\nExchange only\n';
const skill = {
  uri,
  frontmatter: { name: 'refund', description: 'Refund rules' },
  resources: [
    {
      uri,
      size: Buffer.byteLength(text),
      digest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
    },
  ],
};
const capabilities = { tools: {}, resources: {}, extensions: { [extension]: {} } };
const serverInfo = { name: 'skills-fixture', version: '1' };
const results = {
  'server/discover': { supportedVersions: ['2026-07-28'], capabilities, serverInfo },
  initialize: { protocolVersion: '2025-06-18', capabilities, serverInfo },
  'tools/list': { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] },
  'resources/list': { resources: [] },
  'resources/templates/list': { resourceTemplates: [] },
  'skills/list': { skills: [skill] },
  'skills/get': { skill },
  'resources/read': { contents: [{ uri, mimeType: 'text/markdown', text }] },
};

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const declared =
    params?._meta?.['io.modelcontextprotocol/clientCapabilities']?.extensions?.[extension];
  const result = method.startsWith('skills/') && !declared ? undefined : results[method];
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id,
      ...(result
        ? { result: { resultType: 'complete', ttlMs: 0, cacheScope: 'private', ...result } }
        : { error: { code: -32601, message: 'Method not found' } }),
    })}\n`,
  );
});
