import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ServerCard from '../../frontend/src/components/ServerCard';
import ResourcesPage from '../../frontend/src/pages/ResourcesPage';

let mockCanList = true;
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ auth: { user: { isAdmin: true } } }),
}));
jest.mock('@/contexts/ToastContext', () => ({ useToast: () => ({}) }));
jest.mock('@/hooks/useBuiltinResourceData', () => ({
  useBuiltinResourceData: () => ({ resources: [] }),
}));
jest.mock('@/hooks/useCapabilities', () => ({ useCanPerform: () => mockCanList }));
jest.mock('@/hooks/useSettingsData', () => ({
  useRuntimeSettings: () => ({}),
  useSettingsActions: () => ({}),
}));
jest.mock('@/hooks/useNewTools', () => ({ useNewTools: () => ({ newTools: [] }) }));
jest.mock('../../frontend/src/utils/fetchInterceptor', () => ({}));

beforeEach(() => {
  mockCanList = true;
});

test('the Resources page only manages built-in resources', () => {
  const html = renderToStaticMarkup(createElement(ResourcesPage));
  expect(html).toContain('pages.resources.title');
  expect(html).toContain('builtinResources.add');
  expect(html).not.toContain('resourceTemplates.title');
});

const renderCard = (resourceTemplateCount?: number) =>
  renderToStaticMarkup(
    createElement(ServerCard, {
      server: { name: 'archive', status: 'connected', resources: [], resourceTemplateCount },
      onEdit: jest.fn(),
      onRemove: jest.fn(),
    }),
  );

test('a template-only server shows the visible count alongside the other capabilities', () => {
  const html = renderCard(2);
  expect(html).toContain('server.tools: 0/0');
  expect(html).toContain('server.prompts: 0/0');
  expect(html).toContain('nav.resources: 0/0');
  expect(html).toContain('resourceTemplates.title: 2/2');
  expect(renderCard(0)).toContain('resourceTemplates.title: 0/0');
  expect(renderCard()).toContain('resourceTemplates.title: —');
});

test('expanded tabs show the same template count next to zero static resources', () => {
  // The card starts collapsed. Render the expanded state without adding a DOM dependency.
  const expanded = jest
    .spyOn(React, 'useState')
    .mockImplementationOnce(() => [true, jest.fn()] as never);
  try {
    const text = renderCard(2).replace(/<[^>]*>/g, '');
    expect(text).toContain('server.tools0server.prompts0nav.resources0resourceTemplates.title2/2');
  } finally {
    expanded.mockRestore();
  }
});

test('the template badge requires resource.list', () => {
  mockCanList = false;
  expect(renderCard(2)).not.toContain('resourceTemplates.title');
});
