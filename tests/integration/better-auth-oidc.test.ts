import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

it('keeps Better Auth session maintenance out of repository previews', async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', 'tests/fixtures/better-auth-preview.mts'],
    { cwd: process.cwd(), timeout: 20000 },
  );
  expect(stdout).toContain('Preview leaves valid and expired sessions unchanged');
}, 25000);

it.each([
  { scenario: 'a signed ID token with only a UPN', saved: '', expected: '', mode: 'custom' },
  { scenario: 'a public base URL and no saved redirect', saved: '', expected: '' },
  {
    scenario: 'a saved redirect',
    saved: 'https://hub.example.com/mcphub/login?from=oidc',
    expected: 'https://hub.example.com/mcphub/login?from=oidc',
  },
  {
    scenario: 'an unsupported saved URL',
    saved: 'javascript:void(0)',
    expected: '',
  },
])(
  'completes OIDC login and logout with $scenario',
  async ({ saved, expected, mode }) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'tsx',
        'tests/fixtures/better-auth-oidc.mts',
        saved,
        expected,
        mode ?? 'default',
      ],
      { cwd: process.cwd(), timeout: 20000 },
    );
    expect(stdout).toContain('OIDC sign-in, PKCE, callback, session and sign-out passed');
  },
  25000,
);
