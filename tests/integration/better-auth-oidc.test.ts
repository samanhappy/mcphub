import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

it.each([
  { setting: '', expected: '' },
  {
    setting: 'https://hub.example.com/mcphub/login?from=oidc',
    expected: 'https://hub.example.com/mcphub/login?from=oidc',
  },
  { setting: 'javascript:void(0)', expected: '' },
])(
  'completes OIDC login and logout with redirect setting $setting',
  async ({ setting, expected }) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', 'tests/fixtures/better-auth-oidc.mts', setting, expected],
      { cwd: process.cwd(), timeout: 20000 },
    );
    expect(stdout).toContain('OIDC sign-in, PKCE, callback, session and sign-out passed');
  },
  25000,
);
