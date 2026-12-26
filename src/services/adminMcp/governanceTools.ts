import { projectKey } from './projections.js';
import {
  AdminToolError,
  CONFIRM_ARG,
  expectOk,
  objectSchema,
  preview,
  segment,
  type AdminToolContext,
  type AdminToolDefinition,
} from './toolKit.js';

type Json = Record<string, any>;

const KEY_ID_ARG = {
  type: 'string',
  minLength: 1,
  description: 'Key id, as listed by list_keys.',
} as const;

const fetchKey = async (context: AdminToolContext, id: string): Promise<Json> => {
  const keys = expectOk(await context.call({ method: 'GET', path: '/auth/keys' }));
  const key = (Array.isArray(keys) ? keys : []).find((entry: Json) => entry?.id === id);
  if (!key) throw new AdminToolError(`Key '${id}' not found`);
  return key;
};

/**
 * Settings `update_system_config` may write (ADR 0007 §7). An allow-list, not
 * a deny-list: a field added to SystemConfig later stays non-writable here
 * until it is added deliberately. Nothing that decides who is authenticated,
 * what they may do, what code runs on the host or what network the hub
 * reaches is on it, so smart routing exposes its tuning only: provider URLs,
 * keys, models and the database URL decide where tool data is sent, and code
 * mode runs code.
 */
export const WRITABLE_SYSTEM_CONFIG: Readonly<Record<string, true | readonly string[]>> = {
  dashboardName: true,
  normalizeToolNames: true,
  nameSeparator: true,
  smartRouting: [
    'enabled',
    'progressiveDisclosure',
    'serverDescriptionMode',
    'similarityThreshold',
    'fullSchemaTopN',
    'toolDefinitionFields',
  ],
  toolResultCompression: ['enabled', 'minTokens', 'maxOutputTokens', 'strategy'],
};

/** Every path in `changes` that the allow-list does not name. */
export const findNonWritableConfigPaths = (changes: Json): string[] => {
  const refused: string[] = [];
  for (const [field, value] of Object.entries(changes)) {
    const rule = WRITABLE_SYSTEM_CONFIG[field];
    if (!rule) {
      refused.push(field);
      continue;
    }
    if (rule === true) continue;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      refused.push(field);
      continue;
    }
    for (const nested of Object.keys(value)) {
      if (!rule.includes(nested)) refused.push(`${field}.${nested}`);
    }
  }
  return refused;
};

export const governanceTools: AdminToolDefinition[] = [
  {
    name: 'update_key',
    description:
      "Revoke or narrow a bearer key: rename it, disable it, or set or bring forward its expiry. This endpoint never creates access that outlives the session, so it cannot create keys, re-enable a key, extend or remove an expiry, or change a key's scope, kind or owner: use the dashboard for those.",
    inputSchema: objectSchema(
      {
        id: KEY_ID_ARG,
        name: { type: 'string', minLength: 1, description: 'New name.' },
        enabled: { type: 'boolean', enum: [false], description: 'Only false: disable the key.' },
        expires_at: {
          type: 'string',
          minLength: 1,
          description:
            'New expiry (ISO 8601). Must not be later than the current expiry, if the key has one.',
        },
      },
      ['id'],
    ),
    write: true,
    action: 'key.self.manage',
    routes: ['GET /auth/keys', 'PUT /auth/keys/:id'],
    handler: async (context, args) => {
      const key = await fetchKey(context, args.id);
      const body: Json = {};
      if (args.name !== undefined) body.name = args.name;
      if (args.enabled === false) body.enabled = false;
      if (args.expires_at !== undefined) {
        const requested = Date.parse(args.expires_at);
        if (Number.isNaN(requested))
          throw new AdminToolError('expires_at must be an ISO 8601 date');
        const current = key.expiresAt ? Date.parse(key.expiresAt) : undefined;
        if (current !== undefined && !Number.isNaN(current) && requested > current) {
          throw new AdminToolError(
            'expires_at would extend the key; only an earlier expiry can be set through this endpoint',
          );
        }
        body.expiresAt = new Date(requested).toISOString();
      }
      if (Object.keys(body).length === 0) throw new AdminToolError('No change requested');
      const updated = expectOk(
        await context.call({ method: 'PUT', path: `/auth/keys/${segment(args.id)}`, body }),
      );
      return {
        applied: true,
        summary: `Key '${key.name}' updated`,
        key: updated ? projectKey(updated) : undefined,
      };
    },
  },
  {
    name: 'delete_key',
    description:
      'Delete a bearer key; clients using it lose access at once. Requires confirm: true; without it, returns the key that would be deleted.',
    inputSchema: objectSchema({ id: KEY_ID_ARG, confirm: CONFIRM_ARG }, ['id']),
    write: true,
    action: 'key.self.manage',
    routes: ['GET /auth/keys', 'DELETE /auth/keys/:id'],
    annotations: { destructiveHint: true },
    handler: async (context, args) => {
      const key = await fetchKey(context, args.id);
      if (args.confirm !== true) {
        return preview(`Delete key '${key.name}'`, { key: projectKey(key) });
      }
      expectOk(await context.call({ method: 'DELETE', path: `/auth/keys/${segment(args.id)}` }));
      return { applied: true, summary: `Key '${key.name}' deleted` };
    },
  },
  {
    name: 'update_system_config',
    description:
      'Change hub-wide settings from an allow-list: dashboardName, normalizeToolNames, nameSeparator, smartRouting (enabled, progressiveDisclosure, serverDescriptionMode, similarityThreshold, fullSchemaTopN, toolDefinitionFields) and toolResultCompression (enabled, minTokens, maxOutputTokens, strategy). Authentication, routing, OAuth, network, install, tool policy, provider credentials and URLs, and the admin endpoint itself are dashboard-only; a request touching any of them is refused as a whole.',
    inputSchema: {
      type: 'object',
      properties: {
        changes: {
          type: 'object',
          description: 'The settings to change, shaped like the system configuration.',
          additionalProperties: true,
        },
      },
      required: ['changes'],
      additionalProperties: false,
    },
    write: true,
    action: 'system.config.manage',
    routes: ['PUT /system-config'],
    handler: async (context, args) => {
      const changes: Json = args.changes;
      if (Object.keys(changes).length === 0) throw new AdminToolError('No change requested');
      const refused = findNonWritableConfigPaths(changes);
      if (refused.length > 0) {
        throw new AdminToolError(
          `These settings cannot be changed through the admin MCP endpoint: ${refused.join(', ')}. Nothing was changed.`,
        );
      }
      expectOk(await context.call({ method: 'PUT', path: '/system-config', body: changes }));
      return { applied: true, summary: `Updated ${Object.keys(changes).join(', ')}` };
    },
  },
];
