import { getServerDao } from '../../dao/index.js';
import { withServerConfigLock } from '../serverConfigLock.js';
import { fetchGroup } from './readTools.js';
import {
  AdminToolError,
  CONFIRM_ARG,
  expectOk,
  objectSchema,
  preview,
  segment,
  type AdminToolDefinition,
  type ArgSchema,
} from './toolKit.js';

type Json = Record<string, any>;

/**
 * Transports this endpoint may create or switch to. A stdio server is a host
 * command, so through this endpoint a successful prompt injection would become
 * code execution (ADR 0007 §7). Stdio stays dashboard/API-only.
 */
const REMOTE_TYPES = ['streamable-http', 'sse', 'openapi'] as const;

const SERVER_ARG: ArgSchema = { type: 'string', minLength: 1, description: 'Server name.' };
const GROUP_ARG: ArgSchema = { type: 'string', minLength: 1, description: 'Group id or name.' };
const HEADERS_ARG: ArgSchema = {
  type: 'object',
  description:
    'HTTP headers sent to the upstream server. In update_server a null value removes a header.',
  additionalProperties: { type: ['string', 'null'] },
};

const isStdio = (config: Json): boolean =>
  config.type === 'stdio' || (!config.type && Boolean(config.command));

/** The transport a stored configuration runs with, inferred as the hub does for untyped records. */
const transportOf = (config: Json): string | undefined => {
  if (config.type) return config.type;
  if (config.openapi?.url || config.openapi?.schema) return 'openapi';
  if (config.graphql?.schema || config.graphql?.schemaPath || config.graphql?.operations?.length)
    return 'graphql';
  return config.url ? 'sse' : undefined;
};

/**
 * Refuse a URL the resulting transport would not use: persistence drops `url`
 * from an OpenAPI server and `openapi` from every other type, so the call
 * would report success while the server kept its old endpoint.
 */
const assertEndpointFitsTransport = (type: string | undefined, args: Json, config: Json) => {
  if (type === 'openapi') {
    if (args.url !== undefined)
      throw new AdminToolError('url does not apply to an openapi server; use openapi_url');
    if (!config.openapi?.url && !config.openapi?.schema)
      throw new AdminToolError('openapi_url is required for an openapi server');
    return;
  }
  if (args.openapi_url !== undefined)
    throw new AdminToolError(
      `openapi_url applies only to an openapi server; this server would be ${type ?? 'untyped'}`,
    );
  if ((type === 'sse' || type === 'streamable-http') && !config.url)
    throw new AdminToolError(`url is required for ${type}`);
};

const changed = (result: unknown, summary: string) => ({ applied: true, summary, result });

export const writeTools: AdminToolDefinition[] = [
  {
    name: 'add_server',
    description:
      'Add a remote MCP server (streamable-http, sse) or an OpenAPI server. Stdio servers cannot be added through this endpoint.',
    inputSchema: objectSchema(
      {
        name: SERVER_ARG,
        type: { type: 'string', enum: REMOTE_TYPES, description: 'Transport.' },
        url: { type: 'string', minLength: 1, description: 'Server URL (streamable-http, sse).' },
        openapi_url: {
          type: 'string',
          minLength: 1,
          description: 'OpenAPI specification URL (openapi).',
        },
        headers: HEADERS_ARG,
        description: { type: 'string', description: 'Description shown in the dashboard.' },
        enabled: { type: 'boolean', description: 'Connect right away (default true).' },
      },
      ['name', 'type'],
    ),
    write: true,
    action: 'server.create',
    routes: ['POST /servers'],
    handler: async (context, args) => {
      const config: Json = { type: args.type };
      if (args.openapi_url !== undefined) config.openapi = { url: args.openapi_url };
      if (args.url !== undefined) config.url = args.url;
      assertEndpointFitsTransport(args.type, args, config);
      if (args.headers) {
        config.headers = Object.fromEntries(
          Object.entries(args.headers as Record<string, string | null>).filter(
            ([, value]) => typeof value === 'string',
          ),
        );
      }
      if (args.description !== undefined) config.description = args.description;
      if (args.enabled !== undefined) config.enabled = args.enabled;
      const result = expectOk(
        await context.call({ method: 'POST', path: '/servers', body: { name: args.name, config } }),
      );
      return changed(result ? { name: args.name } : undefined, `Server '${args.name}' added`);
    },
  },
  {
    name: 'update_server',
    description:
      'Change a remote server: URL, OpenAPI URL, transport between remote types, headers, description or name. Stdio servers cannot be changed through this endpoint.',
    inputSchema: objectSchema(
      {
        name: SERVER_ARG,
        type: { type: 'string', enum: REMOTE_TYPES, description: 'New transport.' },
        url: { type: 'string', minLength: 1, description: 'New server URL.' },
        openapi_url: {
          type: 'string',
          minLength: 1,
          description: 'New OpenAPI specification URL.',
        },
        headers: HEADERS_ARG,
        description: { type: 'string', description: 'New description.' },
        new_name: { type: 'string', minLength: 1, description: 'Rename the server.' },
      },
      ['name'],
    ),
    write: true,
    action: 'server.manage',
    routes: ['GET /servers/:name', 'PUT /servers/:name'],
    handler: async (context, args) => {
      if (Object.keys(args).length === 1) throw new AdminToolError('No change requested');
      // The update route replaces the whole configuration, so the patch is
      // merged into the latest stored record under the same lock the route
      // takes: a concurrent update cannot land between this read and the write.
      return withServerConfigLock(args.name, args.new_name, async () => {
        // Visibility and permission go through the gated read first; the stored
        // record is only used server-side to rebuild the full configuration the
        // update route expects, so secret values never leave the hub.
        expectOk(await context.call({ method: 'GET', path: `/servers/${segment(args.name)}` }));
        const stored = await getServerDao().findById(args.name);
        if (!stored) throw new AdminToolError(`Server '${args.name}' not found`);
        const { name: _name, ...current } = stored as Json;
        if (isStdio(current)) {
          throw new AdminToolError(
            'Stdio servers are managed from the dashboard or the REST API, not through the admin MCP endpoint',
          );
        }
        const config: Json = { ...current };
        if (args.type !== undefined) config.type = args.type;
        if (args.url !== undefined) config.url = args.url;
        if (args.openapi_url !== undefined)
          config.openapi = { ...(current.openapi ?? {}), url: args.openapi_url };
        if (args.description !== undefined) config.description = args.description;
        if (args.headers !== undefined) {
          const headers: Json = { ...(current.headers ?? {}) };
          for (const [key, value] of Object.entries(
            args.headers as Record<string, string | null>,
          )) {
            if (value === null) delete headers[key];
            else headers[key] = value;
          }
          config.headers = headers;
        }
        assertEndpointFitsTransport(transportOf(config), args, config);
        const result = expectOk(
          await context.call({
            method: 'PUT',
            path: `/servers/${segment(args.name)}`,
            body: { config, ...(args.new_name ? { newName: args.new_name } : {}) },
          }),
        );
        return changed(
          result ? { name: args.new_name ?? args.name } : undefined,
          `Server '${args.name}' updated`,
        );
      });
    },
  },
  {
    name: 'toggle_server',
    description:
      'Enable or disable a server. A disabled server is disconnected and exposes no tools.',
    inputSchema: objectSchema(
      { name: SERVER_ARG, enabled: { type: 'boolean', description: 'New state.' } },
      ['name', 'enabled'],
    ),
    write: true,
    action: 'server.manage',
    routes: ['POST /servers/:name/toggle'],
    annotations: { idempotentHint: true },
    handler: async (context, args) => {
      expectOk(
        await context.call({
          method: 'POST',
          path: `/servers/${segment(args.name)}/toggle`,
          body: { enabled: args.enabled },
        }),
      );
      return changed(undefined, `Server '${args.name}' ${args.enabled ? 'enabled' : 'disabled'}`);
    },
  },
  {
    name: 'reload_server',
    description: 'Reconnect a server and refresh its tool list.',
    inputSchema: objectSchema({ name: SERVER_ARG }, ['name']),
    write: true,
    action: 'server.manage',
    routes: ['POST /servers/:name/reload'],
    handler: async (context, args) => {
      expectOk(
        await context.call({ method: 'POST', path: `/servers/${segment(args.name)}/reload` }),
      );
      return changed(undefined, `Server '${args.name}' reloaded`);
    },
  },
  {
    name: 'remove_server',
    description:
      'Delete a server and remove it from every group. Requires confirm: true; without it, returns the groups that would lose the server.',
    inputSchema: objectSchema({ name: SERVER_ARG, confirm: CONFIRM_ARG }, ['name']),
    write: true,
    action: 'server.manage',
    routes: ['GET /servers/:name', 'GET /groups', 'DELETE /servers/:name'],
    annotations: { destructiveHint: true },
    handler: async (context, args) => {
      if (args.confirm !== true) {
        expectOk(await context.call({ method: 'GET', path: `/servers/${segment(args.name)}` }));
        const groups = expectOk(await context.call({ method: 'GET', path: '/groups' }));
        const affected = (Array.isArray(groups) ? groups : [])
          .filter((group: Json) =>
            (group.servers ?? []).some(
              (entry: unknown) =>
                (typeof entry === 'string' ? entry : (entry as Json)?.name) === args.name,
            ),
          )
          .map((group: Json) => group.name);
        return preview(`Delete server '${args.name}'`, { groupsLosingServer: affected });
      }
      expectOk(await context.call({ method: 'DELETE', path: `/servers/${segment(args.name)}` }));
      return changed(undefined, `Server '${args.name}' deleted`);
    },
  },
  {
    name: 'set_tool_enabled',
    description: 'Enable or disable one tool of a server, for every group and route.',
    inputSchema: objectSchema(
      {
        server: SERVER_ARG,
        tool: { type: 'string', minLength: 1, description: 'Tool name as listed by list_tools.' },
        enabled: { type: 'boolean', description: 'New state.' },
      },
      ['server', 'tool', 'enabled'],
    ),
    write: true,
    action: 'server.manage',
    routes: ['POST /servers/:serverName/tools/:toolName/toggle'],
    annotations: { idempotentHint: true },
    handler: async (context, args) => {
      expectOk(
        await context.call({
          method: 'POST',
          path: `/servers/${segment(args.server)}/tools/${segment(args.tool)}/toggle`,
          body: { enabled: args.enabled },
        }),
      );
      return changed(undefined, `Tool '${args.tool}' ${args.enabled ? 'enabled' : 'disabled'}`);
    },
  },
  {
    name: 'set_tool_description',
    description:
      'Override the description a tool is published with, or pass null to restore the upstream description.',
    inputSchema: objectSchema(
      {
        server: SERVER_ARG,
        tool: { type: 'string', minLength: 1, description: 'Tool name as listed by list_tools.' },
        description: {
          type: ['string', 'null'],
          description: 'New description, or null to reset.',
        },
      },
      ['server', 'tool', 'description'],
    ),
    write: true,
    action: 'server.manage',
    routes: [
      'PUT /servers/:serverName/tools/:toolName/description',
      'DELETE /servers/:serverName/tools/:toolName/description',
    ],
    annotations: { idempotentHint: true },
    handler: async (context, args) => {
      const path = `/servers/${segment(args.server)}/tools/${segment(args.tool)}/description`;
      expectOk(
        await context.call(
          args.description === null
            ? { method: 'DELETE', path }
            : { method: 'PUT', path, body: { description: args.description } },
        ),
      );
      return changed(
        undefined,
        args.description === null
          ? `Tool '${args.tool}' uses its upstream description again`
          : `Tool '${args.tool}' description updated`,
      );
    },
  },
  {
    name: 'create_group',
    description:
      'Create a private group, optionally with member servers. Use update_group to change its visibility.',
    inputSchema: objectSchema(
      {
        name: { type: 'string', minLength: 1, description: 'Group name.' },
        description: { type: 'string', description: 'Description.' },
        instructions: {
          type: 'string',
          description:
            "Instructions sent to clients in the MCP initialize response on this group's routes.",
        },
        servers: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Member server names, every tool selected.',
        },
      },
      ['name'],
    ),
    write: true,
    action: 'group.create',
    routes: ['POST /groups'],
    handler: async (context, args) => {
      const group = expectOk(
        await context.call({
          method: 'POST',
          path: '/groups',
          body: {
            name: args.name,
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.instructions !== undefined ? { instructions: args.instructions } : {}),
            ...(args.servers ? { servers: args.servers } : {}),
          },
        }),
      );
      return changed(
        group ? { id: group.id, name: group.name } : undefined,
        `Group '${args.name}' created`,
      );
    },
  },
  {
    name: 'update_group',
    description:
      "Change a group's name, description, instructions, visibility or sharing. Changing visibility or sharing changes who can use the group after this session, so it requires confirm: true.",
    inputSchema: objectSchema(
      {
        group: GROUP_ARG,
        name: { type: 'string', minLength: 1, description: 'New name.' },
        description: { type: 'string', description: 'New description.' },
        instructions: { type: 'string', description: 'New instructions.' },
        visibility: {
          type: 'string',
          enum: ['private', 'group', 'public'],
          description: 'New visibility.',
        },
        shared_with_users: {
          type: 'array',
          items: { type: 'string' },
          description: 'Users the group is shared with.',
        },
        shared_with_user_groups: {
          type: 'array',
          items: { type: 'string' },
          description: 'User groups the group is shared with.',
        },
        confirm: CONFIRM_ARG,
      },
      ['group'],
    ),
    write: true,
    action: 'group.manage',
    routes: ['GET /groups/:id', 'PUT /groups/:id'],
    handler: async (context, args) => {
      const group = await fetchGroup(context, args.group);
      const body: Json = {};
      if (args.name !== undefined) body.name = args.name;
      if (args.description !== undefined) body.description = args.description;
      if (args.instructions !== undefined) body.instructions = args.instructions;
      if (args.visibility !== undefined) body.visibility = args.visibility;
      if (args.shared_with_users !== undefined) body.sharedWithUsers = args.shared_with_users;
      if (args.shared_with_user_groups !== undefined)
        body.sharedWithUserGroups = args.shared_with_user_groups;
      if (Object.keys(body).length === 0) throw new AdminToolError('No change requested');
      const changesAccess =
        body.visibility !== undefined ||
        body.sharedWithUsers !== undefined ||
        body.sharedWithUserGroups !== undefined;
      if (changesAccess && args.confirm !== true) {
        return preview(`Change who can use group '${group.name}'`, {
          current: {
            visibility: group.visibility ?? 'private',
            sharedWithUsers: group.sharedWithUsers ?? [],
            sharedWithUserGroups: group.sharedWithUserGroups ?? [],
          },
          requested: {
            ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
            ...(body.sharedWithUsers !== undefined
              ? { sharedWithUsers: body.sharedWithUsers }
              : {}),
            ...(body.sharedWithUserGroups !== undefined
              ? { sharedWithUserGroups: body.sharedWithUserGroups }
              : {}),
          },
        });
      }
      expectOk(await context.call({ method: 'PUT', path: `/groups/${segment(group.id)}`, body }));
      return changed(undefined, `Group '${group.name}' updated`);
    },
  },
  {
    name: 'delete_group',
    description:
      'Delete a group. Clients using its routes lose access. Requires confirm: true; without it, returns what would be deleted.',
    inputSchema: objectSchema({ group: GROUP_ARG, confirm: CONFIRM_ARG }, ['group']),
    write: true,
    action: 'group.manage',
    routes: ['GET /groups/:id', 'DELETE /groups/:id'],
    annotations: { destructiveHint: true },
    handler: async (context, args) => {
      const group = await fetchGroup(context, args.group);
      if (args.confirm !== true) {
        return preview(`Delete group '${group.name}'`, {
          group: { id: group.id, name: group.name, visibility: group.visibility ?? 'private' },
          serverCount: Array.isArray(group.servers) ? group.servers.length : 0,
        });
      }
      expectOk(await context.call({ method: 'DELETE', path: `/groups/${segment(group.id)}` }));
      return changed(undefined, `Group '${group.name}' deleted`);
    },
  },
  {
    name: 'add_server_to_group',
    description: 'Add a server to a group with every tool selected.',
    inputSchema: objectSchema({ group: GROUP_ARG, server: SERVER_ARG }, ['group', 'server']),
    write: true,
    action: 'group.manage',
    routes: ['GET /groups/:id', 'POST /groups/:id/servers'],
    handler: async (context, args) => {
      const group = await fetchGroup(context, args.group);
      expectOk(
        await context.call({
          method: 'POST',
          path: `/groups/${segment(group.id)}/servers`,
          body: { serverName: args.server },
        }),
      );
      return changed(undefined, `Server '${args.server}' added to group '${group.name}'`);
    },
  },
  {
    name: 'remove_server_from_group',
    description:
      'Remove a server from a group. Requires confirm: true; without it, returns what the group would lose.',
    inputSchema: objectSchema({ group: GROUP_ARG, server: SERVER_ARG, confirm: CONFIRM_ARG }, [
      'group',
      'server',
    ]),
    write: true,
    action: 'group.manage',
    routes: ['GET /groups/:id', 'DELETE /groups/:id/servers/:serverName'],
    annotations: { destructiveHint: true },
    handler: async (context, args) => {
      const group = await fetchGroup(context, args.group);
      if (args.confirm !== true) {
        return preview(`Remove server '${args.server}' from group '${group.name}'`, {
          group: { id: group.id, name: group.name },
          server: args.server,
        });
      }
      expectOk(
        await context.call({
          method: 'DELETE',
          path: `/groups/${segment(group.id)}/servers/${segment(args.server)}`,
        }),
      );
      return changed(undefined, `Server '${args.server}' removed from group '${group.name}'`);
    },
  },
  {
    name: 'set_group_server_tools',
    description:
      "Choose which of a member server's tools a group exposes: 'all', or a list of tool names as listed by list_tools.",
    inputSchema: objectSchema(
      {
        group: GROUP_ARG,
        server: SERVER_ARG,
        tools: {
          oneOf: [
            { type: 'string', enum: ['all'] },
            { type: 'array', items: { type: 'string', minLength: 1 } },
          ],
          description: "'all' or an array of tool names.",
        },
      },
      ['group', 'server', 'tools'],
    ),
    write: true,
    action: 'group.manage',
    routes: ['GET /groups/:id', 'PUT /groups/:id/server-configs/:serverName/tools'],
    annotations: { idempotentHint: true },
    handler: async (context, args) => {
      const group = await fetchGroup(context, args.group);
      expectOk(
        await context.call({
          method: 'PUT',
          path: `/groups/${segment(group.id)}/server-configs/${segment(args.server)}/tools`,
          body: { tools: args.tools },
        }),
      );
      return changed(
        undefined,
        `Tool selection of '${args.server}' in group '${group.name}' updated`,
      );
    },
  },
];
