const apiPost = jest.fn();
jest.mock('../../frontend/src/utils/fetchInterceptor', () => ({
  apiPost: (...args: unknown[]) => apiPost(...args),
}));
import { callTool } from '../../frontend/src/services/toolService';

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

beforeAll(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => 'token' },
  });
});

afterAll(() => {
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
  } else {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

const run = (response: unknown) => {
  apiPost.mockReset().mockResolvedValue(response);
  return callTool({ toolName: 'stock', arguments: {} }, 'shop');
};

const text = (value: string) => ({ type: 'text', text: value });

describe('callTool', () => {
  it('reports a tool that returned isError as failed and keeps its message', async () => {
    const content = [text('No such item: 42')];

    expect(await run({ content, isError: true })).toEqual({ success: false, content });
  });

  it('reports a failed tool without content as failed', async () => {
    expect(await run({ content: [], isError: true })).toEqual({ success: false, content: [] });
  });

  it.each([{}, { isError: false }])('reports a result with %j as successful', async (flags) => {
    const content = [text('3 available')];

    expect(await run({ content, ...flags })).toEqual({ success: true, content });
  });

  it.each([{ content: [] }, {}])('shows structured output for a result with %j', async (result) => {
    const structuredContent = { available: 3, locations: ['A', 'B'] };

    expect(await run({ ...result, structuredContent })).toEqual({
      success: true,
      content: [text(JSON.stringify(structuredContent))],
    });
  });

  it('does not repeat structured output next to content blocks', async () => {
    const content = [text('3 available')];

    expect(await run({ content, structuredContent: { available: 3 } })).toEqual({
      success: true,
      content,
    });
  });

  it('shows the structured output of a failed tool without content', async () => {
    const structuredContent = { code: 'NOT_FOUND' };

    expect(await run({ content: [], structuredContent, isError: true })).toEqual({
      success: false,
      content: [text(JSON.stringify(structuredContent))],
    });
  });

  it('keeps an empty result empty', async () => {
    expect(await run({ content: [] })).toEqual({ success: true, content: [] });
  });

  it('keeps the message of a request that failed', async () => {
    expect(await run({ success: false, message: 'HTTP 502: Bad Gateway' })).toEqual({
      success: false,
      error: 'HTTP 502: Bad Gateway',
    });
  });

  it('names the route member only when one is given', async () => {
    apiPost.mockReset().mockResolvedValue({ content: [] });
    await callTool({ toolName: 'stock', arguments: {} }, 'shop', 'ut');
    await callTool({ toolName: 'stock', arguments: {} }, 'shop');

    expect(apiPost.mock.calls[0][2].headers).toMatchObject({ 'X-MCP-Route': 'ut' });
    expect(apiPost.mock.calls[1][2].headers).not.toHaveProperty('X-MCP-Route');
  });
});
