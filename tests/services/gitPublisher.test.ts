import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GitBranchExists,
  GitConflict,
  InvalidTarget,
  publishTree,
  runGitMarketplace,
  validateTarget,
} from '../../src/services/plugins/publishers/git.js';
import { resolveProxyUrlForTarget } from '../../src/services/proxy.js';
import { UnsafeUrlError } from '../../src/utils/ssrf.js';

const target = {
  repository: 'https://github.com/team/plugins.git',
  branch: 'main',
  username: 'oauth2',
  revision: 'test',
};

it('rejects ambiguous destinations and unsafe refs before invoking Git', async () => {
  for (const repository of [
    'file:///tmp/example.git',
    'http://github.com/team/repo',
    'https://user:key@example.com/a/b',
    'https://example.com/a/../b',
    'https://example.com/a/b?token=secret',
  ]) {
    expect(() => validateTarget({ ...target, repository })).toThrow(InvalidTarget);
  }
  for (const branch of ['-all', 'main:other', 'a..b', 'main.lock', 'a/.b', 'x//y', 'main\n']) {
    expect(() => validateTarget({ ...target, branch })).toThrow(InvalidTarget);
  }
  await expect(
    runGitMarketplace({ ...target, repository: 'https://127.0.0.1/team/plugins.git' }, 'fixture'),
  ).rejects.toThrow(UnsafeUrlError);
  await expect(
    runGitMarketplace(target, 'fixture', undefined, { proxy: 'file:///tmp/proxy' }),
  ).rejects.toThrow('Invalid proxy configuration');
});

it('resolves proxy selection for Git marketplace targets', () => {
  const url = new URL(target.repository);
  const env = {
    HTTPS_PROXY: 'http://proxy.internal:8080',
    HTTP_PROXY: 'http://http-proxy.internal:8080',
  };
  expect(resolveProxyUrlForTarget(url, 'direct', env)).toBeUndefined();
  expect(resolveProxyUrlForTarget(url, 'server', env)).toBe('http://proxy.internal:8080');
  expect(resolveProxyUrlForTarget(url, 'server', { ...env, https_proxy: 'http://lower:3128' })).toBe(
    'http://lower:3128',
  );
  expect(resolveProxyUrlForTarget(url, 'server', { HTTP_PROXY: env.HTTP_PROXY })).toBe(
    'http://http-proxy.internal:8080',
  );
  expect(resolveProxyUrlForTarget(url, 'server', { ...env, NO_PROXY: 'github.com' })).toBeUndefined();
  expect(resolveProxyUrlForTarget(url, 'http://127.0.0.1:7890', env)).toBe('http://127.0.0.1:7890');
  expect(() => resolveProxyUrlForTarget(url, 'socks5://127.0.0.1:1080', env)).toThrow(
    'Invalid proxy configuration',
  );
});

it('pushes only a new or unchanged managed branch and removes withdrawn files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-publish-'));
  const remote = join(root, 'remote.git');
  const run = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'remote.origin.url',
        GIT_CONFIG_VALUE_0: remote,
        GIT_CONFIG_KEY_1: 'user.name',
        GIT_CONFIG_VALUE_1: 'test',
        GIT_CONFIG_KEY_2: 'user.email',
        GIT_CONFIG_VALUE_2: 'test@example.invalid',
      },
    }).trim();
  const files = new Map([
    ['.agents/plugins/marketplace.json', Buffer.from('{}')],
    ['skills/old', Buffer.from('fixture')],
  ]);
  const publish = (commit?: string) => {
    const dir = mkdtempSync(join(root, 'work-'));
    return publishTree(async (...args) => run(dir, ...args), { ...target, commit }, dir, files);
  };
  try {
    mkdirSync(remote);
    run(remote, 'init', '--bare', '--template=');
    const first = await publish();
    expect(run(remote, 'show', 'main:skills/old')).toBe('fixture');
    await expect(publish()).rejects.toThrow(GitBranchExists);
    expect(await publish(first)).toBe(first);
    files.delete('skills/old');
    const second = await publish(first);
    expect(run(remote, 'rev-parse', 'main^')).toBe(first);
    expect(run(remote, 'ls-tree', '-r', '--name-only', 'main')).toBe(
      '.agents/plugins/marketplace.json',
    );
    await expect(publish(first)).rejects.toThrow(GitConflict);
    expect(run(remote, 'rev-parse', 'main')).toBe(second);

    // Adopting an existing branch records its HEAD commit without rewriting history.
    const adoptDir = mkdtempSync(join(root, 'work-'));
    const runAdopt = async (...args: string[]) => run(adoptDir, ...args);
    await expect(publishTree(runAdopt, target, adoptDir)).rejects.toThrow(GitBranchExists);
    const adopted = await publishTree(runAdopt, target, adoptDir, undefined, {
      adoptExisting: true,
    });
    expect(adopted).toBe(second);
    const rejectDir = mkdtempSync(join(root, 'work-'));
    await expect(
      publishTree(
        async (...args) => run(rejectDir, ...args),
        target,
        rejectDir,
        files,
        { adoptExisting: true },
      ),
    ).rejects.toThrow(GitBranchExists);
    const nextFiles = new Map([['.agents/plugins/marketplace.json', Buffer.from('{"v":2}')]]);
    const publishDir = mkdtempSync(join(root, 'work-'));
    const third = await publishTree(
      async (...args) => run(publishDir, ...args),
      { ...target, commit: adopted },
      publishDir,
      nextFiles,
    );
    expect(run(remote, 'rev-parse', 'main^')).toBe(second);
    expect(run(remote, 'rev-parse', 'main')).toBe(third);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
