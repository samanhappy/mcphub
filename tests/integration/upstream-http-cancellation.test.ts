import { getEventListeners, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPClientTransport } from '../../src/clients/mcpSdkClient.js';

const message = { jsonrpc: '2.0' as const, id: 1, method: 'tools/list' };

describe('upstream HTTP cancellation', () => {
  it('releases listeners after each POST and honors pre-aborted requests', async () => {
    const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      fetch: async (_url, init) => {
        init?.signal?.throwIfAborted();
        return new Response(null, { status: 202 });
      },
    });
    await transport.start();
    const compose = jest.spyOn(AbortSignal, 'any');
    try {
      const request = new AbortController();
      for (let i = 0; i < 20; i++) {
        await transport.send(message, { requestSignal: request.signal });
        expect(getEventListeners(request.signal, 'abort')).toHaveLength(0);
      }
      expect(compose).not.toHaveBeenCalled();
      request.abort(new Error('timeout'));
      await expect(transport.send(message, { requestSignal: request.signal })).rejects.toThrow(
        'timeout',
      );
    } finally {
      compose.mockRestore();
      await transport.close();
    }
  });

  it('removes listeners when fetch rejects before headers', async () => {
    const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      fetch: async () => {
        throw new Error('offline');
      },
    });
    const request = new AbortController();
    await transport.start();
    try {
      await expect(transport.send(message, { requestSignal: request.signal })).rejects.toThrow(
        'offline',
      );
      expect(getEventListeners(request.signal, 'abort')).toHaveLength(0);
    } finally {
      await transport.close();
    }
  });

  it('releases the listener after the SSE response ends normally', async () => {
    const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      fetch: async () =>
        new Response(': done\n\n', { headers: { 'Content-Type': 'text/event-stream' } }),
    });
    const request = new AbortController();
    await transport.start();
    try {
      let finish!: () => void;
      const ended = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await transport.send(message, { requestSignal: request.signal, onRequestStreamEnd: finish });
      await ended;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(getEventListeners(request.signal, 'abort')).toHaveLength(0);
    } finally {
      await transport.close();
    }
  });

  it.each(['request', 'transport'])('cancels an open SSE response on %s abort', async (source) => {
    let disconnected!: () => void;
    const closed = new Promise<void>((resolve) => {
      disconnected = resolve;
    });
    const server = createServer((_req, res) => {
      res.once('close', disconnected);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': connected\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    const request = new AbortController();
    try {
      await transport.start();
      await transport.send(message, { requestSignal: request.signal });
      if (source === 'request') request.abort();
      else await transport.close();
      await closed;
      expect(getEventListeners(request.signal, 'abort')).toHaveLength(0);
    } finally {
      await transport.close();
      server.closeAllConnections();
      server.close();
    }
  });
});
