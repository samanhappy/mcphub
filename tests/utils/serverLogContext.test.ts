import {
  attributeToolCallLogs,
  bindServerLogContext,
  getRunningTool,
  getServerLogContext,
  getToolLogContext,
  trackRunningTool,
  withServerLogContext,
  withToolCallLogContext,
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

  it('attributes a call once its tool is resolved, without touching other calls', async () => {
    const call = (tool: string) =>
      withToolCallLogContext(async () => {
        const before = getToolLogContext();
        await new Promise((resolve) => setImmediate(resolve));
        attributeToolCallLogs('alpha', tool);
        await new Promise((resolve) => setImmediate(resolve));
        return [before, getServerLogContext(), getToolLogContext()];
      });

    expect(await Promise.all([call('search'), call('fetch')])).toEqual([
      [undefined, 'alpha', 'search'],
      [undefined, 'alpha', 'fetch'],
    ]);
    expect(getToolLogContext()).toBeUndefined();
  });

  it('drops the tool for server work started inside a call', () => {
    const seen = withToolCallLogContext(() => {
      attributeToolCallLogs('alpha', 'search');
      return withServerLogContext('alpha', () => [getServerLogContext(), getToolLogContext()]);
    });

    expect(seen).toEqual(['alpha', undefined]);
  });

  it('names the running tool only while a connection runs no other tool', () => {
    const connection = {};
    const seen = [getRunningTool(connection)];
    const endFirst = trackRunningTool(connection, 'search');
    const endSecond = trackRunningTool(connection, 'search');
    seen.push(getRunningTool(connection));
    const endOther = trackRunningTool(connection, 'fetch');
    seen.push(getRunningTool(connection));
    endFirst();
    endOther();
    seen.push(getRunningTool(connection));
    endSecond();
    seen.push(getRunningTool(connection));

    expect(seen).toEqual([undefined, 'search', undefined, 'search', undefined]);
  });
});
