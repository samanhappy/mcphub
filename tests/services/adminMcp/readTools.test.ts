import type { ManagementCall } from '../../../src/services/adminMcp/dispatch.js';
import { readTools } from '../../../src/services/adminMcp/readTools.js';
import {
  AdminToolError,
  validateArguments,
  type AdminToolContext,
} from '../../../src/services/adminMcp/toolKit.js';

const getLogsTool = () => readTools.find((entry) => entry.name === 'get_logs')!;
const pid = String(process.pid);
const logRow = (
  ts: number,
  type: string,
  message: string,
  serverName?: string,
  source = 'main',
) => ({
  timestamp: ts,
  type,
  source,
  processId: pid,
  message,
  ...(serverName ? { serverName } : {}),
});
const out = (ts: number, level: string, message: string, serverName?: string) => ({
  timestamp: new Date(ts).toISOString(),
  level,
  message,
  ...(serverName ? { serverName } : {}),
});

const createContext = (logs: Record<string, unknown>[], status = 200) => {
  const calls: ManagementCall[] = [];
  const context: AdminToolContext = {
    call: async (call) => {
      calls.push(call);
      if (status >= 400) return { status, body: { success: false, message: 'Bad server filter' } };
      const server = call.query?.server;
      const data = server ? logs.filter((item) => item.serverName === server) : logs;
      return { status, body: { success: true, data } };
    },
  };
  return { context, calls };
};

describe('get_logs', () => {
  const sampleLogs = [
    logRow(1000, 'info', 'hub started'),
    logRow(2000, 'warn', 'retrying alpha', 'alpha'),
    logRow(3000, 'error', 'Upstream server stderr: untrusted', 'alpha'),
    logRow(4000, 'error', 'child alpha line', 'alpha', 'child'),
    logRow(5000, 'error', 'alpha connect failed', 'alpha'),
    logRow(6000, 'info', 'beta connected', 'beta'),
  ];

  it('validates optional server argument in inputSchema', () => {
    const schema = getLogsTool().inputSchema;
    expect(validateArguments(schema, {})).toEqual({});
    expect(validateArguments(schema, { server: 'alpha', level: 'error', limit: 10 })).toEqual({
      server: 'alpha',
      level: 'error',
      limit: 10,
    });
    expect(() => validateArguments(schema, { server: '' })).toThrow(AdminToolError);
    expect(() => validateArguments(schema, { server: 123 })).toThrow(AdminToolError);
  });

  it('queries GET /logs without query when server is omitted and preserves serverName', async () => {
    const { context, calls } = createContext(sampleLogs);
    const result = (await getLogsTool().handler(context, {})) as { entries: unknown[] };
    expect(calls).toEqual([{ method: 'GET', path: '/logs' }]);
    expect(result.entries).toEqual([
      out(1000, 'info', 'hub started'),
      out(2000, 'warn', 'retrying alpha', 'alpha'),
      out(5000, 'error', 'alpha connect failed', 'alpha'),
      out(6000, 'info', 'beta connected', 'beta'),
    ]);
  });

  it('passes ?server=<name>, filters by level/limit, and drops stderr/child entries', async () => {
    const { context, calls } = createContext(sampleLogs);
    const byLevel = (await getLogsTool().handler(context, { server: 'alpha', level: 'error' })) as {
      entries: unknown[];
    };
    expect(calls).toEqual([{ method: 'GET', path: '/logs', query: { server: 'alpha' } }]);
    expect(byLevel.entries).toEqual([out(5000, 'error', 'alpha connect failed', 'alpha')]);

    const byLimit = (await getLogsTool().handler(context, { server: 'alpha', limit: 1 })) as {
      entries: unknown[];
    };
    expect(byLimit.entries).toEqual(byLevel.entries);
  });

  it('propagates controller errors as AdminToolError', async () => {
    const { context } = createContext([], 400);
    await expect(getLogsTool().handler(context, { server: '' })).rejects.toThrow(AdminToolError);
  });
});
