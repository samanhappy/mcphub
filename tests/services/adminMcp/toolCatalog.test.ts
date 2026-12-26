import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv from 'ajv';
import { governanceTools } from '../../../src/services/adminMcp/governanceTools.js';
import { readTools } from '../../../src/services/adminMcp/readTools.js';
import { writeTools } from '../../../src/services/adminMcp/writeTools.js';
import { MANAGEMENT_ACTIONS } from '../../../src/services/authorization/catalog.js';

const tools = [...readTools, ...writeTools, ...governanceTools];

/**
 * Every `authenticatedRouter.<method>('<path>', requireManagementPermission('<action>'`
 * declaration in src/routes/index.ts, keyed by "METHOD /path". The admin tools
 * dispatch through these routes, so each route a tool names must exist and be
 * gated, and the tool's own action must be one of those gates.
 */
const readGatedRoutes = (): Map<string, string[]> => {
  const source = readFileSync(resolve(process.cwd(), 'src/routes/index.ts'), 'utf8');
  // Gates bound to a constant, e.g. `const requireGroupManage = requireManagementPermission('group.manage', ...)`.
  const aliases = new Map<string, string>();
  for (const match of source.matchAll(
    /const\s+([A-Za-z]+)\s*=\s*requireManagementPermission\(\s*'([^']+)'/g,
  )) {
    aliases.set(match[1], match[2]);
  }
  const pattern =
    /authenticatedRouter\.(get|post|put|delete|patch)\(\s*'([^']+)',\s*(?:requireManagementPermission\(\s*'([^']+)'|([A-Za-z]+)\s*,)/g;
  const routes = new Map<string, string[]>();
  for (const match of source.matchAll(pattern)) {
    const action = match[3] ?? aliases.get(match[4]);
    if (!action) continue;
    const key = `${match[1].toUpperCase()} ${match[2]}`;
    routes.set(key, [...(routes.get(key) ?? []), action]);
  }
  return routes;
};

const gatedRoutes = readGatedRoutes();

describe('admin MCP tool catalog', () => {
  it('uses unique, flat snake_case names', () => {
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z]+(_[a-z]+)*$/);
  });

  it('never mints credentials or reaches stdio configuration', () => {
    const names = tools.map((tool) => tool.name);
    for (const forbidden of ['create_key', 'reset_key', 'create_user', 'call_tool']) {
      expect(names).not.toContain(forbidden);
    }
    for (const tool of tools) {
      const schema = JSON.stringify(tool.inputSchema);
      expect(schema).not.toMatch(/"(command|args|env)"/);
    }
  });

  it('marks read tools read-only and write tools as writes', () => {
    for (const tool of readTools) {
      expect(tool.write).toBe(false);
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.routes.every((route) => route.startsWith('GET '))).toBe(true);
    }
    for (const tool of [...writeTools, ...governanceTools]) {
      expect(tool.write).toBe(true);
      expect(tool.routes.some((route) => !route.startsWith('GET '))).toBe(true);
    }
  });

  it('asks for confirm on every destructive tool', () => {
    for (const tool of tools.filter((entry) => entry.annotations?.destructiveHint)) {
      expect(tool.inputSchema.properties).toHaveProperty('confirm');
    }
  });

  it('publishes input schemas that a standard JSON Schema validator accepts', () => {
    // Clients may validate arguments against the tools/list schema before the
    // call reaches the hub, so the published schema must be plain JSON Schema.
    const ajv = new Ajv({ strict: true, allowUnionTypes: true });
    for (const tool of tools) {
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"nullable"');
      expect(() => ajv.compile(tool.inputSchema)).not.toThrow();
    }
  });

  it.each([
    [
      'set_tool_description',
      { server: 's', tool: 't', description: null },
      { server: 's', tool: 't', description: 1 },
    ],
    [
      'update_server',
      { name: 's', headers: { Authorization: null, 'X-Team': 'ops' } },
      { name: 's', headers: { Authorization: 1 } },
    ],
  ])('lets a schema-validating client send the documented null of %s', (name, valid, invalid) => {
    const tool = tools.find((entry) => entry.name === name)!;
    const validate = new Ajv({ allowUnionTypes: true }).compile(tool.inputSchema);
    expect(validate(valid)).toBe(true);
    expect(validate(invalid)).toBe(false);
  });

  it('parses the gated routes of the management router', () => {
    expect(gatedRoutes.size).toBeGreaterThan(20);
  });

  it.each(tools.map((tool) => [tool.name, tool] as const))(
    '%s dispatches only through gated management routes',
    (_name, tool) => {
      expect(MANAGEMENT_ACTIONS).toContain(tool.action);
      const gates = tool.routes.flatMap((route) => {
        const routeGates = gatedRoutes.get(route);
        expect({ route, gated: Boolean(routeGates) }).toEqual({ route, gated: true });
        return routeGates ?? [];
      });
      expect(gates).toContain(tool.action);
    },
  );
});
