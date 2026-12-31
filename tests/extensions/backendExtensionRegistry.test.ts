import express from 'express';
import {
  clearBackendExtensionsForTest,
  getBackendExtensions,
  hasBackendExtension,
  initializeBackendExtensions,
  registerBackendExtension,
  registerBackendExtensionPrincipalMiddlewares,
  registerBackendExtensionRoutes,
  shutdownBackendExtensions,
} from '../../src/extensions/registry.js';

describe('BackendExtension registry', () => {
  afterEach(() => {
    clearBackendExtensionsForTest();
  });

  it('registers extensions, prevents duplicate ids, and supports idempotent unregister', () => {
    const unregister = registerBackendExtension({ id: 'custom-ext' });
    expect(hasBackendExtension('custom-ext')).toBe(true);
    expect(getBackendExtensions().map((ext) => ext.id)).toEqual(['custom-ext']);

    expect(() => registerBackendExtension({ id: 'custom-ext' })).toThrow(
      /already registered/,
    );

    unregister();
    unregister();
    expect(hasBackendExtension('custom-ext')).toBe(false);
    expect(getBackendExtensions()).toEqual([]);
  });

  it('rejects empty extension ids', () => {
    expect(() => registerBackendExtension({ id: '' })).toThrow(/non-empty id/);
    expect(() => registerBackendExtension({ id: '   ' })).toThrow(/non-empty id/);
  });

  it('initializes in registration order and shuts down in reverse (LIFO) order', async () => {
    const events: string[] = [];

    registerBackendExtension({
      id: 'first',
      initialize: () => {
        events.push('init:first');
      },
      shutdown: () => {
        events.push('shutdown:first');
      },
    });
    registerBackendExtension({
      id: 'second',
      initialize: async () => {
        events.push('init:second');
      },
      shutdown: async () => {
        events.push('shutdown:second');
      },
    });

    await initializeBackendExtensions();
    await shutdownBackendExtensions();

    expect(events).toEqual([
      'init:first',
      'init:second',
      'shutdown:second',
      'shutdown:first',
    ]);
  });

  it('continues shutting down remaining extensions when one shutdown throws', async () => {
    const events: string[] = [];

    registerBackendExtension({
      id: 'first',
      shutdown: () => {
        events.push('shutdown:first');
      },
    });
    registerBackendExtension({
      id: 'failing',
      shutdown: () => {
        events.push('shutdown:failing');
        throw new Error('boom');
      },
    });

    await expect(shutdownBackendExtensions()).resolves.toBeUndefined();
    expect(events).toEqual(['shutdown:failing', 'shutdown:first']);
  });

  it('mounts principal middlewares and routes on the authenticated router', () => {
    const router = express.Router();
    const mounted: string[] = [];

    registerBackendExtension({
      id: 'sample',
      registerPrincipalMiddleware: (r) => {
        expect(r).toBe(router);
        mounted.push('principal');
      },
      registerRoutes: (r) => {
        expect(r).toBe(router);
        mounted.push('routes');
      },
    });

    registerBackendExtensionPrincipalMiddlewares(router);
    registerBackendExtensionRoutes(router);

    expect(mounted).toEqual(['principal', 'routes']);
  });
});
