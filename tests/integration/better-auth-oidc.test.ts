import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

it.each([
  { scenario: 'no redirect', env: '', saved: '', expected: '' },
  {
    scenario: 'a saved redirect',
    env: '',
    saved: 'https://hub.example.com/mcphub/login?from=oidc',
    expected: 'https://hub.example.com/mcphub/login?from=oidc',
  },
  {
    scenario: 'an environment override',
    env: 'https://hub.example.com/override',
    saved: 'https://hub.example.com/login',
    expected: 'https://hub.example.com/override',
  },
  {
    scenario: 'an unsupported environment URL',
    env: 'javascript:void(0)',
    saved: '',
    expected: '',
  },
])(
  'completes OIDC login and logout with $scenario',
  async ({ env, saved, expected }) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', 'tests/fixtures/better-auth-oidc.mts', env, saved, expected],
      { cwd: process.cwd(), timeout: 20000 },
    );
    expect(stdout).toContain('OIDC sign-in, PKCE, callback, session and sign-out passed');
  },
  25000,
);
