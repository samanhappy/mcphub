import {
  bindServerLogContext,
  getServerLogContext,
  withServerLogContext,
} from '../../src/utils/serverLogContext.js';

describe('serverLogContext', () => {
  it('follows async continuations of the work it wraps', async () => {
    const seen = await withServerLogContext('alpha', async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return getServerLogContext();
    });

    expect(seen).toBe('alpha');
    expect(getServerLogContext()).toBeUndefined();
  });

  it('clears an inherited server when run with undefined', () => {
    const seen = withServerLogContext('alpha', () =>
      withServerLogContext(undefined, () => getServerLogContext()),
    );

    expect(seen).toBeUndefined();
  });

  it('keeps a bound callback on its server when another server calls it', () => {
    const callback = bindServerLogContext(
      'beta',
      (suffix: string) => `${getServerLogContext()}${suffix}`,
    );

    expect(withServerLogContext('alpha', () => callback('!'))).toBe('beta!');
  });
});
