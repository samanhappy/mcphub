import React from 'react';
import type { Tool } from '../../frontend/src/types';

const mockShowToast = jest.fn();
const mockUpdateToolTags = jest.fn();

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

jest.mock('lucide-react', () => ({
  X: () => null,
}));

jest.mock('../../frontend/src/components/icons/LucideIcons', () => ({
  ChevronDown: () => null,
  ChevronRight: () => null,
  Play: () => null,
  Loader: () => null,
  Edit: () => null,
  Check: () => null,
  Copy: () => null,
}));

jest.mock('../../frontend/src/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: mockShowToast }),
}));

jest.mock('../../frontend/src/hooks/useSettingsData', () => ({
  useRuntimeSettings: () => ({ nameSeparator: '-' }),
}));

jest.mock('../../frontend/src/services/toolService', () => ({
  callTool: jest.fn(),
  updateToolDescription: jest.fn(),
  resetToolDescription: jest.fn(),
  updateToolHiddenParams: jest.fn(),
  updateToolResultCompression: jest.fn(),
  updateToolTags: mockUpdateToolTags,
}));

jest.mock('../../frontend/src/components/ui/ToggleGroup', () => ({
  Switch: () => null,
}));
jest.mock('../../frontend/src/components/ui/DynamicForm', () => () => null);
jest.mock('../../frontend/src/components/ui/ToolResult', () => () => null);
jest.mock('../../frontend/src/components/ui/ResetDescriptionButton', () => () => null);
jest.mock('../../frontend/src/components/ui/ToolFileStagingEditor', () => () => null);

import ToolCard from '../../frontend/src/components/ui/ToolCard';
import { SERVER_TAG_MAX_LENGTH } from '../../frontend/src/utils/serverTags';

function elements(node: unknown): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function applyBrowserMaxLength(
  input: React.ReactElement<Record<string, unknown>>,
  rawValue: string,
): string {
  const maxLength = input.props.maxLength;
  return typeof maxLength === 'number' ? rawValue.slice(0, maxLength) : rawValue;
}

const flushAsync = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

function mountToolCard(initialTags: string[] = [], onTagsUpdate = jest.fn()) {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let stateIndex = 0;
  let refIndex = 0;
  let idIndex = 0;

  const stateSpy = jest.spyOn(React, 'useState').mockImplementation((initial?: unknown) => {
    const slot = stateIndex++;
    if (!(slot in states)) {
      states[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    }
    const setter = (next: unknown) => {
      states[slot] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[slot]) : next;
    };
    return [states[slot], setter] as never;
  });
  const refSpy = jest.spyOn(React, 'useRef').mockImplementation((initial?: unknown) => {
    const slot = refIndex++;
    if (!(slot in refs)) {
      refs[slot] = { current: initial };
    }
    return refs[slot] as never;
  });
  const effectSpy = jest.spyOn(React, 'useEffect').mockImplementation(() => undefined);
  const callbackSpy = jest.spyOn(React, 'useCallback').mockImplementation((fn) => fn);
  const idSpy = jest.spyOn(React, 'useId').mockImplementation(() => `id-${idIndex++}`);

  const tool: Tool = {
    name: 'erp-query',
    description: 'Query ERP records',
    inputSchema: { type: 'object', properties: {} },
    enabled: true,
    tags: initialTags,
  };

  const renderTree = () => {
    stateIndex = 0;
    refIndex = 0;
    idIndex = 0;
    return ToolCard({
      server: 'erp',
      tool,
      serverTags: [],
      onTagsUpdate,
    });
  };

  // Expand the card so the tag input section is rendered.
  let tree = renderTree();
  const header = elements(tree).find((node) => typeof node.props.onClick === 'function')!;
  (header.props.onClick as (event: unknown) => void)({ stopPropagation: jest.fn() });
  tree = renderTree();

  const getTagInput = () => {
    tree = renderTree();
    const input = elements(tree).find(
      (node) => node.type === 'input' && node.props.placeholder === 'tool.tagsPlaceholder',
    );
    expect(input).toBeDefined();
    return input!;
  };

  const unmount = () => {
    stateSpy.mockRestore();
    refSpy.mockRestore();
    effectSpy.mockRestore();
    callbackSpy.mockRestore();
    idSpy.mockRestore();
  };

  return { getTagInput, unmount, onTagsUpdate };
}

describe('ToolCard tag paste and validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUpdateToolTags.mockImplementation(async (_server: string, _tool: string, tags: string[]) => ({
      success: true,
      tags,
    }));
  });

  it('removes the aggregate input maxLength and saves pasted multi-tag input without truncation', async () => {
    const onTagsUpdate = jest.fn();
    const { getTagInput, unmount } = mountToolCard([], onTagsUpdate);
    try {
      const input = getTagInput();
      expect(input.props.maxLength).toBeUndefined();

      const sixtyAs = 'a'.repeat(60);
      const pasted = `${sixtyAs},finance`;
      const browserValue = applyBrowserMaxLength(input, pasted);

      (input.props.onChange as (event: unknown) => void)({
        target: { value: browserValue },
        nativeEvent: { isComposing: false },
      });
      await flushAsync();

      expect(mockUpdateToolTags).toHaveBeenCalledTimes(1);
      expect(mockUpdateToolTags).toHaveBeenCalledWith('erp', 'erp-query', [sixtyAs, 'finance']);
      expect(onTagsUpdate).toHaveBeenCalledWith('erp-query', [sixtyAs, 'finance']);
      expect(mockShowToast).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('rejects a single 65-character tag on Enter and in pasted comma-separated input', async () => {
    const { getTagInput, unmount } = mountToolCard();
    try {
      const tooLong = 'a'.repeat(SERVER_TAG_MAX_LENGTH + 1);
      expect(tooLong).toHaveLength(65);

      const input = getTagInput();
      (input.props.onChange as (event: unknown) => void)({
        target: { value: applyBrowserMaxLength(input, tooLong) },
        nativeEvent: { isComposing: false },
      });

      const updatedInput = getTagInput();
      expect(updatedInput.props.value).toBe(tooLong);

      const preventDefault = jest.fn();
      (updatedInput.props.onKeyDown as (event: unknown) => void)({
        key: 'Enter',
        keyCode: 13,
        nativeEvent: { isComposing: false },
        preventDefault,
      });
      await flushAsync();

      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(mockUpdateToolTags).not.toHaveBeenCalled();
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.stringContaining(`tool.tagTooLong:{"max":${SERVER_TAG_MAX_LENGTH}}`),
        'error',
      );

      mockShowToast.mockClear();
      (getTagInput().props.onChange as (event: unknown) => void)({
        target: { value: applyBrowserMaxLength(getTagInput(), `${tooLong},finance`) },
        nativeEvent: { isComposing: false },
      });
      await flushAsync();

      expect(mockUpdateToolTags).not.toHaveBeenCalled();
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.stringContaining(`tool.tagTooLong:{"max":${SERVER_TAG_MAX_LENGTH}}`),
        'error',
      );
    } finally {
      unmount();
    }
  });

  it('preserves IME composition guards on comma input and Enter keyDown', async () => {
    const { getTagInput, unmount } = mountToolCard();
    try {
      const input = getTagInput();
      (input.props.onChange as (event: unknown) => void)({
        target: { value: 'sales,' },
        nativeEvent: { isComposing: true },
      });
      await flushAsync();

      expect(mockUpdateToolTags).not.toHaveBeenCalled();
      expect(getTagInput().props.value).toBe('sales,');

      const preventDefaultComposing = jest.fn();
      (getTagInput().props.onKeyDown as (event: unknown) => void)({
        key: 'Enter',
        keyCode: 13,
        nativeEvent: { isComposing: true },
        preventDefault: preventDefaultComposing,
      });
      await flushAsync();

      expect(preventDefaultComposing).not.toHaveBeenCalled();
      expect(mockUpdateToolTags).not.toHaveBeenCalled();

      const preventDefaultKeyCode229 = jest.fn();
      (getTagInput().props.onKeyDown as (event: unknown) => void)({
        key: 'Enter',
        keyCode: 229,
        nativeEvent: { isComposing: false },
        preventDefault: preventDefaultKeyCode229,
      });
      await flushAsync();

      expect(preventDefaultKeyCode229).not.toHaveBeenCalled();
      expect(mockUpdateToolTags).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });
});
