import React from 'react';
import type { ServerFormData } from '../../frontend/src/types';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('react-router-dom', () => ({
  Link: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
jest.mock('lucide-react', () => ({
  AlertCircle: () => null,
  Info: () => null,
}));
jest.mock('../../frontend/src/hooks/useSettingsData', () => ({
  useRuntimeSettings: () => ({ fileStagingConfig: { enabled: false } }),
}));
jest.mock('../../frontend/src/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: jest.fn() }),
}));
jest.mock('../../frontend/src/services/toolService', () => ({
  updateServerStaging: jest.fn(),
}));
jest.mock('../../frontend/src/components/ui/ToggleGroup', () => ({ Switch: () => null }));
jest.mock('../../frontend/src/components/ui/Select', () => ({ Select: () => null }));

import { RuntimeSection } from '../../frontend/src/components/server-form/RuntimeSection';

type Element = React.ReactElement<Record<string, unknown>>;

function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children)];
}

const baseForm = (overrides: Partial<ServerFormData> = {}): ServerFormData => ({
  name: 'demo',
  description: '',
  tags: [],
  url: '',
  command: 'npx',
  arguments: '',
  args: [],
  type: 'stdio',
  env: [],
  headers: [],
  passthroughHeaders: '',
  visibility: 'private',
  sharedWithUsers: [],
  sharedWithUserGroups: [],
  options: { timeout: 60000, resetTimeoutOnProgress: true },
  oauth: { identityMode: 'shared', clientId: '', clientSecret: '' },
  keepAlive: { enabled: true, interval: 60000 },
  perSessionClient: false,
  credentialTemplate: [],
  ...overrides,
});

function mountRuntime(serverType: ServerFormData['type'] = 'stdio') {
  const states: unknown[] = [];
  let slot = 0;
  const onOptionsChange = jest.fn();
  const setFormData = jest.fn();

  jest.spyOn(React, 'useState').mockImplementation((initial?: unknown) => {
    const index = slot++;
    if (!(index in states)) states[index] = initial;
    const setter = (next: unknown) => {
      states[index] =
        typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[index]) : next;
    };
    return [states[index], setter] as never;
  });

  const render = () => {
    slot = 0;
    return elements(
      RuntimeSection({
        formData: baseForm({ type: serverType }),
        setFormData,
        serverType: serverType ?? 'stdio',
        isAdmin: true,
        onOptionsChange,
        onFieldMutated: jest.fn(),
      }),
    );
  };

  return {
    input: (id: string) => render().find((node) => node.props.id === id)!,
    onOptionsChange,
    setFormData,
  };
}

function type(input: Element, value: string) {
  (input.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value },
  });
}

describe('RuntimeSection timeout parsing', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps a timeout written in exponent form instead of truncating it', () => {
    const form = mountRuntime('stdio');
    type(form.input('timeout'), '1e4');
    expect(form.onOptionsChange).toHaveBeenCalledWith('timeout', 10000);
  });

  it('does not turn a fractional timeout into a different integer', () => {
    const form = mountRuntime('stdio');
    type(form.input('timeout'), '1500.5');
    expect(form.onOptionsChange).toHaveBeenCalledWith('timeout', 1500.5);
  });

  it('keeps a max total timeout written in exponent form', () => {
    const form = mountRuntime('stdio');
    type(form.input('maxTotalTimeout'), '1e4');
    expect(form.onOptionsChange).toHaveBeenCalledWith('maxTotalTimeout', 10000);
  });

  it('keeps a keep-alive interval written in exponent form', () => {
    const form = mountRuntime('sse');
    type(form.input('keepAliveInterval'), '1e4');
    const updater = form.setFormData.mock.calls[0][0] as (prev: ServerFormData) => ServerFormData;
    expect(updater(baseForm({ type: 'sse' })).keepAlive?.interval).toBe(10000);
  });
});
