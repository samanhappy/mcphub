import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import ServerCard from '../../frontend/src/components/ServerCard';
import type { Server } from '../../frontend/src/types';

let mockUser: { username: string; isAdmin: boolean };
let mockGranted: string[];

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ auth: { user: mockUser } }) }));
jest.mock('@/contexts/ToastContext', () => ({ useToast: () => ({}) }));
jest.mock('@/hooks/useCapabilities', () => ({
  useCanPerform: (action: string) => mockGranted.includes(action),
}));
jest.mock('@/hooks/useSettingsData', () => ({
  useRuntimeSettings: () => ({}),
  useSettingsActions: () => ({}),
}));
jest.mock('@/hooks/useNewTools', () => ({ useNewTools: () => ({ newTools: [] }) }));
jest.mock('../../frontend/src/utils/fetchInterceptor', () => ({}));
jest.mock('@/components/ui/DeleteDialog', () => () => null);
jest.mock('@/components/ui/ConfirmDialog', () => () => null);
jest.mock('@/components/ui/CopyClientConfigDialog', () => () => null);

const NAME = 'my files & 日志/1';

// The menu and the error details start closed. Render them open without adding
// a DOM dependency.
const renderOpenCard = (server: Partial<Server> = {}) => {
  const open = jest
    .spyOn(React, 'useState')
    .mockImplementation(((initial: unknown) => [
      initial === false ? true : typeof initial === 'function' ? initial() : initial,
      jest.fn(),
    ]) as never);
  try {
    return renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(ServerCard, {
          server: { name: NAME, status: 'disconnected', owner: 'admin', ...server } as Server,
          onEdit: jest.fn(),
          onRemove: jest.fn(),
        }),
      ),
    );
  } finally {
    open.mockRestore();
  }
};

const logLinks = (html: string) =>
  [...html.matchAll(/<a [^>]*href="(\/logs[^"]*)"[^>]*>.*?<\/a>/g)].map(([link, href]) => {
    expect(link).toContain('server.viewLogs');
    return href;
  });

beforeEach(() => {
  mockUser = { username: 'admin', isAdmin: true };
  mockGranted = ['diagnostics.read'];
});

test('the card menu links to the logs of this server, with its name encoded', () => {
  const [href, ...others] = logLinks(renderOpenCard());
  expect(others).toEqual([]);
  expect(href).toBe(`/logs?server=${encodeURIComponent(NAME)}`);
  expect(new URL(href, 'http://hub.test').searchParams.get('server')).toBe(NAME);
});

test('a failing server also links to its logs next to the error details', () => {
  expect(logLinks(renderOpenCard({ error: 'spawn ENOENT' }))).toHaveLength(2);
});

test('someone who may read logs but not manage the server gets only the logs link', () => {
  mockUser = { username: 'auditor', isAdmin: false };
  const html = renderOpenCard();
  expect(logLinks(html)).toHaveLength(1);
  expect(html).not.toContain('server.edit');
  expect(html).not.toContain('server.delete');
});

test('the links are hidden from users who cannot open the Logs page', () => {
  mockGranted = [];
  const html = renderOpenCard({ error: 'spawn ENOENT' });
  expect(html).toContain('server.edit');
  expect(logLinks(html)).toEqual([]);

  mockUser = { username: 'member', isAdmin: false };
  expect(renderOpenCard()).not.toContain('common.moreActions');
});

test('the card menu offers optional authorization only while online without credentials', () => {
  const oauth = { authorizationState: 'unknown' } as const;
  const html = renderOpenCard({ status: 'connected', oauth });
  expect(html).toContain('status.online');
  expect(html.indexOf('status.authorize')).toBeGreaterThan(html.indexOf('server.viewLogs'));
  expect(
    renderOpenCard({ status: 'connected', oauth: { ...oauth, connected: true } }),
  ).not.toContain('status.authorize');
  expect(renderOpenCard({ status: 'disconnected', oauth })).not.toContain('status.authorize');
  expect(renderOpenCard({ status: 'connected', oauth, enabled: false })).not.toContain(
    'status.authorize',
  );
});
