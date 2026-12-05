import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  MANAGEMENT_ACTIONS,
  RESOURCE_SCOPED_ACTIONS,
} from '../../src/services/authorization/catalog.js';

const routesSource = readFileSync(resolve(process.cwd(), 'src/routes/index.ts'), 'utf8');

/** Extracts each `requireManagementPermission(...)` call, including nested calls. */
const readGateCalls = (source: string): string[] => {
  const calls: string[] = [];
  const marker = 'requireManagementPermission(';
  let index = source.indexOf(marker);
  while (index !== -1) {
    let depth = 0;
    let cursor = index + marker.length - 1;
    for (; cursor < source.length; cursor += 1) {
      if (source[cursor] === '(') depth += 1;
      else if (source[cursor] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    calls.push(source.slice(index, cursor + 1));
    index = source.indexOf(marker, cursor + 1);
  }
  return calls;
};

const gateCalls = readGateCalls(routesSource);
const gatedActions = gateCalls.map((call) => call.match(/requireManagementPermission\(\s*'([^']+)'/)?.[1]);

describe('management gates declared in src/routes/index.ts', () => {
  it('gates at least one route', () => {
    expect(gateCalls.length).toBeGreaterThan(0);
    expect(gatedActions.every((action) => Boolean(action))).toBe(true);
  });

  it('only gates actions from the management catalog', () => {
    const catalog = new Set<string>(MANAGEMENT_ACTIONS);
    const unknown = [...new Set(gatedActions.filter((action) => !catalog.has(action as never)))];
    expect(unknown).toEqual([]);
  });

  it('never gates a data-plane action', () => {
    const dataPlane = ['server.discover', 'server.invoke', 'tool.discover', 'tool.invoke'];
    expect(gatedActions.filter((action) => dataPlane.includes(action as string))).toEqual([]);
  });

  it('always supplies a resource resolver for a resource-scoped action', () => {
    const missing = gateCalls.filter((call) => {
      const action = call.match(/requireManagementPermission\(\s*'([^']+)'/)?.[1];
      return (
        action &&
        RESOURCE_SCOPED_ACTIONS.has(action as never) &&
        !call.includes('resolveResource')
      );
    });
    expect(missing).toEqual([]);
  });
});
