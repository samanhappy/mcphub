import { describe, expect, it } from '@jest/globals';
import { normalizeServerConfigForPersistence } from '../../src/utils/serverConfigPersistence.js';
import { ServerConfigValidationError } from '../../src/utils/serverConfigValidation.js';

describe('route server config persistence (#1961)', () => {
  it('infers type route and defaults requireIdentical to true', () => {
    const normalized = normalizeServerConfigForPersistence({
      route: {
        primary: ' data_rt_test ',
        members: {
          ' rt_test ': ' data_rt_test ',
          ut: 'data_ut',
        },
      },
    });

    expect(normalized.type).toBe('route');
    expect(normalized.route).toEqual({
      primary: 'data_rt_test',
      requireIdentical: true,
      members: {
        rt_test: 'data_rt_test',
        ut: 'data_ut',
      },
    });
  });

  it('rejects missing primary, empty members, primary absent from members, or invalid defaultRoute', () => {
    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'route',
        route: { primary: '', members: { a: 'srv_a' } },
      }),
    ).toThrow(ServerConfigValidationError);

    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'route',
        route: { primary: 'srv_a', members: {} },
      }),
    ).toThrow(ServerConfigValidationError);

    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'route',
        route: { primary: 'srv_a', members: { b: 'srv_b' } },
      }),
    ).toThrow(ServerConfigValidationError);

    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'route',
        route: { primary: 'srv_a', defaultRoute: 'missing', members: { a: 'srv_a' } },
      }),
    ).toThrow(ServerConfigValidationError);
  });

  it('clears route config when switching server type away from route', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      route: { primary: 'srv_a', members: { a: 'srv_a' } },
    });

    expect(normalized.type).toBe('streamable-http');
    expect(normalized.route).toBeUndefined();
  });

  it('rejects route keys that cannot be sent as a header value', () => {
    const withKey = (key: string) => () =>
      normalizeServerConfigForPersistence({
        type: 'route',
        route: { primary: 'srv_a', members: { [key]: 'srv_a' } },
      });
    expect(withKey('生产')).toThrow(/printable ASCII/);
    expect(withKey('a\nb')).toThrow(/printable ASCII/);
    expect(withKey('ut-1 (eu)')).not.toThrow();
  });
});
