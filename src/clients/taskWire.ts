import { AsyncLocalStorage } from 'node:async_hooks';
import type { Client } from './mcpSdkClient.js';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
const capabilitiesKey = 'io.modelcontextprotocol/clientCapabilities';
type Transport = NonNullable<Client['transport']>;
type Message = Parameters<Transport['send']>[0];
// SDK 2.1 reserves tasks/get and tasks/cancel for the removed 2025 core
// methods. Use its custom request codec for the extension and put the real
// method on the wire before the transport derives Mcp-Method and Mcp-Name.
export const TASK_REQUEST = 'mcphub/extension-task';
type Flight = {
  method: 'tools/call' | 'tasks/get' | 'tasks/update' | 'tasks/cancel';
  sampling: boolean;
  result?: unknown;
  clear?: () => void;
};
const active = new AsyncLocalStorage<Flight>();

// SDK 2.1 rejects extension result types before returning tools/call. Keep the
// original response only for the matching opted-in call, without changing the
// SDK's validation of complete, input_required, or unknown results.
export async function taskExchange<T>(
  method: Flight['method'],
  send: () => Promise<T>,
  accept?: (result: unknown) => T,
  sampling = false,
): Promise<T> {
  const flight: Flight = { method, sampling };
  try {
    return await active.run(flight, send);
  } catch (error) {
    if (accept && flight.result && (error as { code?: string })?.code === 'UNSUPPORTED_RESULT_TYPE')
      return accept(flight.result);
    throw error;
  } finally {
    flight.clear?.();
  }
}

export function taskWire() {
  const pending = new Map<string | number, Flight>();
  return {
    send(message: Message): Message {
      const flight = active.getStore();
      if (
        !flight ||
        !('method' in message) ||
        message.method !== (flight.method === 'tools/call' ? flight.method : TASK_REQUEST) ||
        !('id' in message)
      )
        return message;
      if (message.method === 'tools/call') {
        const id = message.id;
        flight.clear?.();
        pending.set(id, flight);
        flight.clear = () => pending.delete(id);
      }
      const meta = message.params?._meta;
      const capabilities = meta?.[capabilitiesKey] as { extensions?: object } | undefined;
      return {
        ...message,
        method: flight.method,
        params: {
          ...message.params,
          _meta: {
            ...meta,
            [capabilitiesKey]: {
              ...capabilities,
              ...(flight.sampling ? { sampling: {} } : {}),
              extensions: { ...capabilities?.extensions, [TASKS_EXTENSION]: {} },
            },
          },
        },
      };
    },
    receive(message: Message) {
      if (!('result' in message)) return;
      const flight = pending.get(message.id);
      if (flight && message.result.resultType === 'task') flight.result = message.result;
    },
  };
}
