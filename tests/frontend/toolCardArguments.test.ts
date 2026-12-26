import React from 'react';
import type { RouteValidationStatus, Tool } from '../../frontend/src/types';

const mockCallTool = jest.fn();

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('lucide-react', () => ({ X: () => null }));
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
  useToast: () => ({ showToast: jest.fn() }),
}));
jest.mock('../../frontend/src/hooks/useSettingsData', () => ({
  useRuntimeSettings: () => ({ nameSeparator: '-' }),
}));
jest.mock('../../frontend/src/services/toolService', () => ({ callTool: mockCallTool }));
jest.mock('../../frontend/src/components/ui/ToggleGroup', () => ({ Switch: () => null }));
jest.mock('../../frontend/src/components/ui/DynamicForm', () => () => null);
jest.mock('../../frontend/src/components/ui/ToolResult', () => () => null);
jest.mock('../../frontend/src/components/ui/ResetDescriptionButton', () => () => null);
jest.mock('../../frontend/src/components/ui/ToolFileStagingEditor', () => () => null);

import DynamicForm from '../../frontend/src/components/ui/DynamicForm';
import { Select } from '../../frontend/src/components/ui/Select';
import ToolCard from '../../frontend/src/components/ui/ToolCard';

type Element = React.ReactElement<Record<string, unknown>>;

function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children)];
}

const tool: Tool = {
  name: 'erp-query',
  description: 'Query ERP records',
  inputSchema: {
    type: 'object',
    properties: { paging: { type: 'object' }, extra: { type: 'object' }, query: { type: 'string' } },
    required: ['paging', 'query'],
  },
  enabled: true,
};

// Opens the card with its run form.
function openRunForm(routeStatus?: RouteValidationStatus) {
  jest.spyOn(React, 'useState').mockImplementation(((initial?: unknown) => {
    const value = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [value === false ? true : value, jest.fn()];
  }) as never);
  jest.spyOn(React, 'useRef').mockImplementation((initial?: unknown) => ({ current: initial }));
  jest.spyOn(React, 'useEffect').mockImplementation(() => undefined);
  jest.spyOn(React, 'useCallback').mockImplementation((fn) => fn);
  jest.spyOn(React, 'useId').mockImplementation(() => 'id');
  mockCallTool.mockReset().mockResolvedValue({ success: true, content: [] });

  return elements(ToolCard({ server: 'erp', tool, routeStatus }));
}

// Submits the values and returns the arguments sent.
async function submit(values: Record<string, unknown>, routeStatus?: RouteValidationStatus) {
  const form = openRunForm(routeStatus).find((node) => node.type === DynamicForm)!;
  await (form.props.onSubmit as (values: unknown) => Promise<void>)(values);

  expect(mockCallTool).toHaveBeenCalledTimes(1);
  return mockCallTool.mock.calls[0][0].arguments;
}

afterEach(() => jest.restoreAllMocks());

describe('ToolCard arguments', () => {
  it('sends a required object that is empty', async () => {
    expect(await submit({ paging: {}, query: 'open' })).toEqual({ paging: {}, query: 'open' });
  });

  it('drops an optional object, a null number and blank strings', async () => {
    expect(await submit({ paging: { page: 2 }, extra: {}, page: null, query: ' ' })).toEqual({
      paging: { page: 2 },
    });
  });
});

describe('ToolCard on a route server', () => {
  const routeStatus: RouteValidationStatus = {
    status: 'ok',
    requireIdentical: true,
    checkedAt: '',
    members: [
      { synonym: 'ut', isPrimary: false, status: 'error', reason: 'Version mismatch', checkedAt: '' },
      { synonym: 'rt', isPrimary: true, status: 'ok', checkedAt: '' },
    ],
  };

  it('offers the members and disables those that cannot be called', () => {
    const select = openRunForm(routeStatus).find((node) => node.type === Select)!;
    expect(select.props.value).toBe('rt');
    expect(select.props.options).toEqual([
      { value: 'ut', label: 'ut · Version mismatch', disabled: true },
      { value: 'rt', label: 'rt · server.route.primaryBadge', disabled: false },
    ]);
  });

  it('sends the selected member with the call', async () => {
    await submit({ paging: {}, query: 'open' }, routeStatus);
    expect(mockCallTool.mock.calls[0].slice(1)).toEqual(['erp', 'rt']);
  });

  it('shows no member picker for other servers', () => {
    expect(openRunForm().some((node) => node.type === Select)).toBe(false);
  });
});
