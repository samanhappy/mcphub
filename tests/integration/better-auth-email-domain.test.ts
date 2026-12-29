import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

it('refuses SSO sign-in outside the allowed email domains', async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', 'tests/fixtures/better-auth-email-domain.mts'],
    { cwd: process.cwd(), timeout: 20000 },
  );
  expect(stdout).toContain('Email-domain allowlist sign-in checks passed');
}, 25000);
