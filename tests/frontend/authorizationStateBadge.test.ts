import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AuthorizationStateBadge,
  ServerStatusDot,
} from '../../frontend/src/components/ui/StatusDot';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const onClick = jest.fn();

describe('AuthorizationStateBadge', () => {
  it('renders unknown with stored credentials as a neutral non-action status', () => {
    const html = renderToStaticMarkup(
      createElement(AuthorizationStateBadge, {
        authorizationState: 'unknown',
        hasStoredCredentials: true,
        onClick,
      }),
    );

    expect(html).toContain('hub-status muted');
    expect(html).toContain('status.authUnverified');
    expect(html).toContain('status.authUnverifiedWithCredentialsHint');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('hub-status warn');
  });

  it('renders unknown without stored credentials as an explicit warning action', () => {
    const html = renderToStaticMarkup(
      createElement(AuthorizationStateBadge, {
        authorizationState: 'unknown',
        hasStoredCredentials: false,
        onClick,
      }),
    );

    expect(html).toContain('<button type="button"');
    expect(html).toContain('hub-status warn');
    expect(html).toContain('hub-authorization-action');
    expect(html).toContain('status.authUnverifiedWithoutCredentialsHint');
    expect(html).toContain('↗');
  });

  it('keeps unauthorized highly visible and actionable even with stored credentials', () => {
    const html = renderToStaticMarkup(
      createElement(AuthorizationStateBadge, {
        authorizationState: 'unauthorized',
        hasStoredCredentials: true,
        onClick,
      }),
    );

    expect(html).toContain('<button type="button"');
    expect(html).toContain('hub-status err');
    expect(html).toContain('hub-authorization-action');
    expect(html).toContain('status.authUnauthorizedHint');
  });

  it('renders authorized as a non-action success status', () => {
    const html = renderToStaticMarkup(
      createElement(AuthorizationStateBadge, {
        authorizationState: 'authorized',
        hasStoredCredentials: true,
      }),
    );

    expect(html).toContain('hub-status ok');
    expect(html).toContain('status.authVerifiedHint');
    expect(html).not.toContain('<button');
  });
});

describe('ServerStatusDot authorization actions', () => {
  it('does not offer reauthorization for unknown with stored credentials', () => {
    const html = renderToStaticMarkup(
      createElement(ServerStatusDot, {
        status: 'connected',
        authorizationState: 'unknown',
        hasStoredCredentials: true,
        onAuthClick: onClick,
      }),
    );

    expect(html).toContain('hub-status muted');
    expect(html).not.toContain('<button');
  });

  it('offers an authorization action for unknown without stored credentials', () => {
    const html = renderToStaticMarkup(
      createElement(ServerStatusDot, {
        status: 'connected',
        authorizationState: 'unknown',
        hasStoredCredentials: false,
        onAuthClick: onClick,
      }),
    );

    expect(html).toContain('<button type="button"');
    expect(html).toContain('hub-authorization-action');
  });
});
