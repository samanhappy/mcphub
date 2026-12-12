import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  MANAGEMENT_ACTIONS,
  RESOURCE_SCOPED_ACTIONS,
} from '../../src/services/authorization/catalog.js';

const routesSource = readFileSync(resolve(process.cwd(), 'src/routes/index.ts'), 'utf8');

const MARKER = 'requireManagementPermission(';

/**
 * Extracts each `requireManagementPermission(...)` call. Parens inside strings
 * and comments are not counted, so an unbalanced paren in a comment can never
 * end a call early and hide the gate that follows it.
 */
const readGateCalls = (source: string): string[] => {
  const calls: string[] = [];
  let index = source.indexOf(MARKER);
  while (index !== -1) {
    let depth = 0;
    let cursor = index + MARKER.length - 1;
    let quote: string | null = null;
    for (; cursor < source.length; cursor += 1) {
      const char = source[cursor];
      const next = source[cursor + 1];
      if (quote) {
        if (char === '\\') {
          cursor += 1;
        } else if (char === quote) {
          quote = null;
        }
        continue;
      }
      if (char === '/' && next === '/') {
        const lineEnd = source.indexOf('\n', cursor);
        cursor = lineEnd === -1 ? source.length : lineEnd;
        continue;
      }
      if (char === '/' && next === '*') {
        const blockEnd = source.indexOf('*/', cursor + 2);
        cursor = blockEnd === -1 ? source.length : blockEnd + 1;
        continue;
      }
      if (char === "'" || char === '"' || char === '`') {
        quote = char;
        continue;
      }
      if (char === '(') {
        depth += 1;
      } else if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }
    calls.push(source.slice(index, cursor + 1));
    index = source.indexOf(MARKER, cursor + 1);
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

  it('extracts every gate call, so a parse slip cannot silently skip one', () => {
    expect(gateCalls.length).toBe(routesSource.split(MARKER).length - 1);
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
