import {
  findNonWritableConfigPaths,
  governanceTools,
} from '../../../src/services/adminMcp/governanceTools.js';
import type { ManagementCall } from '../../../src/services/adminMcp/dispatch.js';
import { AdminToolError, type AdminToolContext } from '../../../src/services/adminMcp/toolKit.js';

const tool = (name: string) => {
  const found = governanceTools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};

const contextWithKeys = (keys: Record<string, unknown>[]) => {
  const calls: ManagementCall[] = [];
  const context: AdminToolContext = {
    call: async (call) => {
      calls.push(call);
      if (call.method === 'GET' && call.path === '/auth/keys') {
        return { status: 200, body: { success: true, data: keys } };
      }
      return { status: 200, body: { success: true, data: { ...keys[0], ...(call.body ?? {}) } } };
    },
  };
  return { context, calls };
};

const writes = (calls: ManagementCall[]) => calls.filter((call) => call.method !== 'GET');

describe('findNonWritableConfigPaths', () => {
  it('accepts allow-listed fields and nested tuning keys', () => {
    expect(
      findNonWritableConfigPaths({
        dashboardName: 'Hub',
        smartRouting: { enabled: true, similarityThreshold: 0.4 },
        toolResultCompression: { strategy: 'auto' },
      }),
    ).toEqual([]);
  });

  it('lists every refused path', () => {
    expect(
      findNonWritableConfigPaths({
        routing: { skipAuth: true },
        adminMcp: { readOnly: false },
        smartRouting: { enabled: true, dbUrl: 'postgres://x', llmProviderBaseUrl: 'https://x' },
        toolResultCompression: true,
      }).sort(),
    ).toEqual(
      [
        'adminMcp',
        'routing',
        'smartRouting.dbUrl',
        'smartRouting.llmProviderBaseUrl',
        'toolResultCompression',
      ].sort(),
    );
  });
});

describe('update_key', () => {
  const key = {
    id: 'k1',
    name: 'ci',
    enabled: true,
    accessType: 'all',
    expiresAt: '2027-06-01T00:00:00.000Z',
  };

  it('offers no argument that widens a key', () => {
    const properties = Object.keys(tool('update_key').inputSchema.properties ?? {}).sort();
    expect(properties).toEqual(['enabled', 'expires_at', 'id', 'name']);
    expect(tool('update_key').inputSchema.properties?.enabled.enum).toEqual([false]);
    expect(governanceTools.map((entry) => entry.name)).not.toContain('create_key');
  });

  it('disables a key and brings its expiry forward', async () => {
    const { context, calls } = contextWithKeys([key]);
    await tool('update_key').handler(context, {
      id: 'k1',
      enabled: false,
      expires_at: '2027-01-01T00:00:00Z',
    });
    expect(writes(calls)).toEqual([
      {
        method: 'PUT',
        path: '/auth/keys/k1',
        body: { enabled: false, expiresAt: '2027-01-01T00:00:00.000Z' },
      },
    ]);
  });

  it('refuses to extend an expiry, and changes nothing', async () => {
    const { context, calls } = contextWithKeys([key]);
    await expect(
      tool('update_key').handler(context, {
        id: 'k1',
        name: 'x',
        expires_at: '2028-01-01T00:00:00Z',
      }),
    ).rejects.toThrow(/extend/);
    expect(writes(calls)).toEqual([]);
  });

  it('sets an expiry on a key that has none', async () => {
    const { context, calls } = contextWithKeys([{ ...key, expiresAt: undefined }]);
    await tool('update_key').handler(context, { id: 'k1', expires_at: '2030-01-01T00:00:00Z' });
    expect(writes(calls)[0].body).toEqual({ expiresAt: '2030-01-01T00:00:00.000Z' });
  });

  it('refuses an unknown key and an empty change', async () => {
    const { context } = contextWithKeys([key]);
    await expect(tool('update_key').handler(context, { id: 'nope', name: 'x' })).rejects.toThrow(
      AdminToolError,
    );
    await expect(tool('update_key').handler(context, { id: 'k1' })).rejects.toThrow(/No change/);
  });
});

describe('delete_key', () => {
  it('previews without confirm and deletes with it', async () => {
    const { context, calls } = contextWithKeys([{ id: 'k1', name: 'ci', token: 'sk-live-x' }]);
    const previewResult = await tool('delete_key').handler(context, { id: 'k1' });
    expect(previewResult).toMatchObject({ applied: false, confirmationRequired: true });
    expect(JSON.stringify(previewResult)).not.toContain('sk-live');
    expect(writes(calls)).toEqual([]);

    await tool('delete_key').handler(context, { id: 'k1', confirm: true });
    expect(writes(calls)).toEqual([{ method: 'DELETE', path: '/auth/keys/k1' }]);
  });
});

describe('update_system_config', () => {
  it('refuses the whole request when any path is not writable', async () => {
    const { context, calls } = contextWithKeys([]);
    await expect(
      tool('update_system_config').handler(context, {
        changes: { dashboardName: 'Hub', routing: { skipAuth: true } },
      }),
    ).rejects.toThrow(/routing/);
    expect(writes(calls)).toEqual([]);
  });

  it('writes allow-listed changes through the system config route', async () => {
    const { context, calls } = contextWithKeys([]);
    await tool('update_system_config').handler(context, { changes: { dashboardName: 'Hub' } });
    expect(writes(calls)).toEqual([
      { method: 'PUT', path: '/system-config', body: { dashboardName: 'Hub' } },
    ]);
  });
});
