import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ServerStatusDot } from '../../frontend/src/components/ui/StatusDot';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const render = (props: Partial<ComponentProps<typeof ServerStatusDot>>) =>
  renderToStaticMarkup(
    createElement(ServerStatusDot, {
      status: 'connected',
      onAuthClick: jest.fn(),
      ...props,
    }),
  );

describe('ServerStatusDot authorization actions', () => {
  it.each(['unknown', 'authorized'] as const)(
    'shows only Online for %s with credentials',
    (authorizationState) => {
      expect(render({ authorizationState, hasStoredCredentials: true })).toBe(render({}));
    },
  );

  it('keeps Online alongside optional authorization', () => {
    const html = render({ authorizationState: 'unknown', hasStoredCredentials: false });
    expect(html).toContain('status.online');
    expect(html).toContain('<button type="button"');
    expect(html).toContain('status.authorize');
    expect(html).toContain('↗');
  });

  it.each(['connected', 'oauth_required'] as const)(
    'offers just Reauthorize after rejection when %s',
    (status) => {
      const html = render({
        status,
        authorizationState: 'unauthorized',
        hasStoredCredentials: true,
      });
      expect(html.match(/<button/g)).toHaveLength(1);
      expect(html).toContain('status.reauthorize');
      expect(html).not.toMatch(/status\.(online|oauthRequired)/);
    },
  );

  it('offers a single action for initial OAuth login', () => {
    const html = render({ status: 'oauth_required' });
    expect(html).toContain('status.authorize');
    expect(html).not.toContain('status.oauthRequired');
  });

  it('keeps required authorization visible on read-only surfaces', () => {
    const html = render({ authorizationState: 'unauthorized', onAuthClick: undefined });
    expect(html).toContain('status.oauthRequired');
    expect(html).not.toContain('<button');
  });

  it('does not mask offline status with an authorization action', () => {
    const html = render({ status: 'disconnected', authorizationState: 'unauthorized' });
    expect(html).toContain('status.offline');
    expect(html).not.toContain('<button');
  });
});
