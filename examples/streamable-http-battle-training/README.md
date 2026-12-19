# Streamable HTTP MCP Example (`battle.training`)

This example shows how to wire a public, zero-auth Streamable HTTP MCP server (`https://api.battle.training/mcp`) into **MCPHub** and verify the full MCP `2025-03-26` handshake (`initialize` → `notifications/initialized` → `tools/list` → `tools/call`).

Because no `Authorization` header is sent, only public read-only tools (such as leaderboard and rules inspection) are callable on the server.

## 1. Import into MCPHub

Merge [`mcp_settings.json`](./mcp_settings.json) into your MCPHub `mcp_settings.json` (or upload it via the MCPHub dashboard).

## 2. Run the smoke verifier

Direct against the upstream Streamable HTTP endpoint (Node.js 20+):

```bash
node examples/streamable-http-battle-training/verify_streamable_http.mjs
```

Or through your running MCPHub proxy:

```bash
MCP_URL=http://localhost:3000/mcp node examples/streamable-http-battle-training/verify_streamable_http.mjs
```

## 3. Run offline unit tests

```bash
node --test examples/streamable-http-battle-training/verify_streamable_http.test.mjs
```
