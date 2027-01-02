import { randomUUID } from 'node:crypto';
import { fromJsonSchema, ProtocolError, type Server } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Client } from '../clients/mcpSdkClient.js';
import { TASK_REQUEST, TASKS_EXTENSION, taskExchange } from '../clients/taskWire.js';
import type { ServerInfo } from '../types/index.js';
import { isStdioServer } from './mcpConnectionLifecycle.js';
import { RequestContextService, type RequestContext } from './requestContextService.js';
import { requiresRequestCredentials } from './requestScopedRuntime.js';

const task = z.looseObject({
  taskId: z.string().min(1).max(4096),
  status: z.enum(['working', 'input_required', 'completed', 'failed', 'cancelled']),
  ttlMs: z.number().int().nonnegative().nullable().optional(),
});
const taskParams = fromJsonSchema<{ taskId: string }>({
  type: 'object',
  properties: { taskId: { type: 'string', maxLength: 128 } },
  required: ['taskId'],
});
const unavailable = () => new ProtocolError(-32602, 'Unknown or unavailable task');
const identities = new WeakMap<Client, symbol>();
const bindings = new Map<
  string,
  {
    scope: string;
    server: string;
    tool: string;
    client: symbol;
    upstreamId: string;
    expires: number;
  }
>();
const eligible = new WeakMap<RequestContext, Set<Client>>();
const maxLifetime = 24 * 60 * 60 * 1000;
const maxBindings = 10000;
let nextSweep = 0;
let reservations = 0;
const scopeOf = (context: RequestContext) =>
  JSON.stringify([
    context.clientStateScope,
    context.username,
    context.keyId,
    context.group,
    RequestContextService.getInstance().getHeader('x-mcphub-state-id'),
  ]);

function hasTasks(capabilities: unknown) {
  const extensions = (capabilities as { extensions?: Record<string, unknown> })?.extensions;
  const value = extensions?.[TASKS_EXTENSION];
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export async function callWithTasks(
  client: Client,
  server: string,
  tool: string,
  send: () => ReturnType<Client['callTool']>,
) {
  const context = RequestContextService.getInstance().getRequestContext();
  if (!context || !eligible.get(context)?.has(client)) return send();
  const capabilities = context.clientCapabilities as { sampling?: object };
  // Any opted-in call may start a task. Reserve before sending, without an
  // await between checking the limit and claiming the last available slot.
  const now = Date.now();
  if (now >= nextSweep || bindings.size + reservations >= maxBindings) {
    for (const [id, entry] of bindings) if (entry.expires <= now) bindings.delete(id);
    nextSweep = now + 60000;
  }
  if (bindings.size + reservations >= maxBindings)
    throw new ProtocolError(-32603, 'Task capacity reached');
  reservations++;
  try {
    return await taskExchange(
      'tools/call',
      send,
      (raw) => {
        const result = task.parse(raw);
        const taskId = randomUUID();
        bindings.set(taskId, {
          scope: scopeOf(context),
          server,
          tool,
          client: identities.get(client)!,
          upstreamId: result.taskId,
          expires: Date.now() + Math.min(result.ttlMs ?? maxLifetime, maxLifetime),
        });
        return { ...result, resultType: 'task', taskId, content: [] };
      },
      !!capabilities.sampling,
    );
  } finally {
    reservations--;
  }
}

export function registerTaskHandlers(
  server: Server,
  candidates: ServerInfo[],
  authorize: (info: ServerInfo, tool: string) => Promise<boolean>,
) {
  const context = RequestContextService.getInstance().getRequestContext();
  if (!context?.stateless) return;
  // A task must stay on its original live connection. A disposable runtime
  // cannot reliably service another stateless request.
  const targets = candidates.filter(
    ({ client, config, status }) =>
      status === 'connected' &&
      client?.getProtocolEra?.() === 'modern' &&
      !config?.perSessionClient &&
      // The idle shutdown timer resumes as soon as tools/call returns a handle.
      !(config?.startOnDemand && isStdioServer(config)) &&
      !requiresRequestCredentials(config) &&
      !config?.passthroughHeaders?.length &&
      hasTasks(client.getServerCapabilities()),
  );
  if (!targets.length) return;
  server.registerCapabilities({
    extensions: { ...server.getCapabilities().extensions, [TASKS_EXTENSION]: {} },
  });
  const enabled = hasTasks(context.clientCapabilities);
  if (enabled) {
    const clients = new Set(targets.map((info) => info.client!));
    for (const client of clients) if (!identities.has(client)) identities.set(client, Symbol());
    eligible.set(context, clients);
  }
  for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel'] as const) {
    server.setRequestHandler(method, { params: taskParams }, async ({ taskId }, { mcpReq }) => {
      if (!enabled)
        throw new ProtocolError(-32021, 'Missing Tasks capability', {
          requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
        });
      const entry = bindings.get(taskId);
      if (!entry || entry.scope !== scopeOf(context)) throw unavailable();
      if (entry.expires <= Date.now()) {
        bindings.delete(taskId);
        throw unavailable();
      }
      const info = targets.find(
        (item) =>
          item.name === entry.server && item.client && identities.get(item.client) === entry.client,
      );
      const client = info?.client;
      if (!client || !info || !(await authorize(info, entry.tool))) throw unavailable();
      if (
        method === 'tasks/update' &&
        (!mcpReq.inputResponses || mcpReq.droppedInputResponseKeys?.length)
      )
        throw new ProtocolError(-32602, 'Expected inputResponses');
      const params = {
        taskId: entry.upstreamId,
        ...(method === 'tasks/update' ? { inputResponses: mcpReq.inputResponses } : {}),
      };
      const result = await taskExchange(method, () =>
        client.request({ method: TASK_REQUEST, params }, z.looseObject({}), {
          signal: mcpReq.signal,
        }),
      );
      if (method !== 'tasks/get') return {};
      const current = task.parse(result);
      if (current.taskId !== entry.upstreamId) throw unavailable();
      return { ...current, taskId };
    });
  }
}
