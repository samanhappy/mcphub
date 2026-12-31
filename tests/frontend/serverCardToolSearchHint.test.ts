import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import ServerCard from '../../frontend/src/components/ServerCard';
import type { Server, Tool } from '../../frontend/src/types';

jest.mock('react-i18next', () => ({
  // Keep the interpolation observable so the assertion can see which tools the
  // card reported as the reason the server matched.
  useTranslation: () => ({
    t: (key: string, options?: { tools?: string }) =>
      options?.tools ? `${key}=${options.tools}` : key,
  }),
}));
jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ auth: { user: { username: 'admin', isAdmin: true } } }),
}));
jest.mock('@/contexts/ToastContext', () => ({ useToast: () => ({}) }));
jest.mock('@/hooks/useCapabilities', () => ({ useCanPerform: () => true }));
jest.mock('@/hooks/useSettingsData', () => ({
  useRuntimeSettings: () => ({}),
  useSettingsActions: () => ({}),
}));
jest.mock('@/hooks/useNewTools', () => ({ useNewTools: () => ({ newTools: [] }) }));
jest.mock('../../frontend/src/utils/fetchInterceptor', () => ({}));
jest.mock('@/components/ui/DeleteDialog', () => () => null);
jest.mock('@/components/ui/ConfirmDialog', () => () => null);
jest.mock('@/components/ui/CopyClientConfigDialog', () => () => null);

const makeTool = (name: string): Tool => ({
  name,
  description: '',
  inputSchema: { type: 'object' },
});

const renderCard = (server: Partial<Server>, searchQuery?: string) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(ServerCard, {
        server: { status: 'connected', enabled: true, ...server } as Server,
        searchQuery,
        onEdit: jest.fn(),
        onRemove: jest.fn(),
      } as never),
    ),
  );

const HINT = 'server.matchedTools';

describe('ServerCard search match hint (#2123)', () => {
  const edtServer: Partial<Server> = {
    name: 'edt_bp_test_lobova_a',
    tools: [makeTool('get_data'), makeTool('put_data'), makeTool('list_runs')],
  };

  it('names the tools that pulled the server into the results', () => {
    const html = renderCard(edtServer, 'data');
    expect(html).toContain(`${HINT}=get_data, put_data`);
    // The collapsed card still shows the server name, so the user can tell the
    // hit apart from a name match.
    expect(html).toContain('edt_bp_test_lobova_a');
  });

  it('says nothing when the visible fields already match the query', () => {
    expect(renderCard({ ...edtServer, name: 'data_rt_test_lobova' }, 'data')).not.toContain(HINT);
  });

  it('says nothing when no search is active', () => {
    expect(renderCard(edtServer)).not.toContain(HINT);
    expect(renderCard(edtServer, '   ')).not.toContain(HINT);
  });

  it('says nothing when the search does not match at all', () => {
    expect(renderCard(edtServer, 'zzz')).not.toContain(HINT);
  });

  it('truncates long tool lists to the first three plus a count', () => {
    const many = ['a_data', 'b_data', 'c_data', 'd_data', 'e_data'].map(makeTool);
    expect(renderCard({ name: 'edt_many', tools: many }, 'data')).toContain(`${HINT}=a_data, b_data, c_data +2`);
  });
});
