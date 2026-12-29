import { Server } from '@modelcontextprotocol/server';
import type { Client } from '../../src/clients/mcpSdkClient.js';
import { TASKS_EXTENSION, taskWire } from '../../src/clients/taskWire.js';
import { callWithTasks, registerTaskHandlers } from '../../src/services/mcpTasks.js';
import { RequestContextService } from '../../src/services/requestContextService.js';

it('reserves capacity before dispatch and counts only live tasks after calls settle', async () => {
  const capabilities = { extensions: { [TASKS_EXTENSION]: {} } };
  const client = {
    getProtocolEra: () => 'modern',
    getServerCapabilities: () => capabilities,
  } as unknown as Client;
  const server = new Server({ name: 'hub', version: '1' });
  await RequestContextService.getInstance().runWithCustomRequestContext(
    { headers: {}, stateless: true, clientCapabilities: capabilities },
    async () => {
      registerTaskHandlers(
        server,
        [
          {
            name: 'jobs',
            client,
            status: 'connected',
            error: null,
            createTime: Date.now(),
            tools: [],
            prompts: [],
            resources: [],
          },
        ],
        async () => true,
      );
      const call = (send: () => ReturnType<Client['callTool']>) =>
        callWithTasks(client, 'jobs', 'start', send);
      const ok = { content: [] };
      let release!: () => void;
      const held = new Promise<typeof ok>((resolve) => {
        release = () => resolve(ok);
      });
      const pending = Array.from({ length: 9999 }, () => call(() => held));
      try {
        await expect(
          call(async () => {
            throw new Error('upstream failed');
          }),
        ).rejects.toThrow('upstream failed');
        await expect(call(async () => ok)).resolves.toEqual(ok);

        const wire = taskWire();
        const task = await call(async () => {
          wire.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start' } });
          wire.receive({
            jsonrpc: '2.0',
            id: 1,
            result: { resultType: 'task', taskId: 'upstream', status: 'working', ttlMs: 60000 },
          });
          throw Object.assign(new Error(), { code: 'UNSUPPORTED_RESULT_TYPE' });
        });
        expect(task).toMatchObject({ resultType: 'task' });
        const send = jest.fn(async () => ok);
        await expect(call(send)).rejects.toThrow('Task capacity reached');
        expect(send).not.toHaveBeenCalled();
      } finally {
        release();
        await Promise.all(pending);
      }
      await expect(call(async () => ok)).resolves.toEqual(ok);
    },
  );
});

it('keeps on-demand STDIO calls synchronous even when another server enables Tasks', async () => {
  const capabilities = { extensions: { [TASKS_EXTENSION]: {} } };
  const upstream = (name: string, startOnDemand: boolean) => ({
    name,
    config: { command: 'jobs', startOnDemand },
    client: {
      getProtocolEra: () => 'modern',
      getServerCapabilities: () => capabilities,
    } as unknown as Client,
    status: 'connected' as const,
    error: null,
    createTime: Date.now(),
    tools: [],
    prompts: [],
    resources: [],
  });
  const idle = upstream('idle', true);
  const shared = upstream('shared', false);
  await RequestContextService.getInstance().runWithCustomRequestContext(
    { headers: {}, stateless: true, clientCapabilities: capabilities },
    async () => {
      const advertised = (...targets: (typeof idle)[]) => {
        const server = new Server({ name: 'hub', version: '1' });
        registerTaskHandlers(server, targets, async () => true);
        return server.getCapabilities().extensions?.[TASKS_EXTENSION];
      };
      expect(advertised(idle)).toBeUndefined();
      expect(advertised(idle, shared)).toEqual({});
      const message = {
        jsonrpc: '2.0' as const,
        id: 1,
        method: 'tools/call',
        params: { name: 'start' },
      };
      for (const target of [idle, shared]) {
        const send = async () => {
          const sent = taskWire().send(message);
          if (target === idle) expect(sent).toEqual(message);
          else
            expect(sent).toMatchObject({
              params: { _meta: { 'io.modelcontextprotocol/clientCapabilities': capabilities } },
            });
          return { content: [] };
        };
        await expect(callWithTasks(target.client, target.name, 'start', send)).resolves.toEqual({
          content: [],
        });
      }
    },
  );
});
