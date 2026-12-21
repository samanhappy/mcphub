import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { GitMarketplaceTarget } from '../../../types/gitMarketplace.js';
import { assertSafeUrl } from '../../../utils/ssrf.js';
import { resolveProxyUrlForTarget } from '../../proxy.js';

export class GitConflict extends Error {}
export class GitBranchExists extends Error {}
export class InvalidTarget extends Error {}

export function validateTarget({ repository, branch, username }: GitMarketplaceTarget) {
  if (
    typeof repository !== 'string' ||
    repository.length > 512 ||
    !/^https:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?(?:\/[a-zA-Z0-9_.-]+){2,}$/.test(repository) ||
    repository.split('/').some((p) => p === '.' || p === '..') ||
    !URL.canParse(repository) ||
    typeof username !== 'string' ||
    !/^[a-zA-Z0-9_.+@-]{1,128}$/.test(username) ||
    typeof branch !== 'string' ||
    branch.length > 200 ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(branch) ||
    branch.includes('..') ||
    branch.endsWith('.') ||
    branch.split('/').some((p) => !p || p.startsWith('.') || p.endsWith('.lock'))
  )
    throw new InvalidTarget();
}

const exec = promisify(execFile);
export type GitCommand = (...args: string[]) => Promise<string>;

export interface PublishTreeOptions {
  adoptExisting?: boolean;
}

// Create a new branch, optionally adopt an existing remote branch HEAD, or advance
// the exact commit we last published. Never check out files supplied by the remote.
export async function publishTree(
  git: GitCommand,
  target: GitMarketplaceTarget,
  dir: string,
  files?: ReadonlyMap<string, Buffer>,
  options?: PublishTreeOptions,
) {
  const ref = 'refs/heads/' + target.branch;
  const previous = target.commit ?? '';
  await git('init', '--quiet', '--template=');
  const head = await git('ls-remote', '--refs', 'origin', ref);
  if (!previous) {
    if (head) {
      if (!files && options?.adoptExisting) {
        const suffix = '\t' + ref;
        const commit = head.endsWith(suffix) ? head.slice(0, -suffix.length) : '';
        if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new GitConflict();
        return commit;
      }
      throw new GitBranchExists();
    }
    if (!files) return '';
  } else {
    if (head !== previous + '\t' + ref) throw new GitConflict();
    if (!files) return previous;
  }
  for (const [path, bytes] of files) {
    const file = join(dir, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  }
  await git('add', '--force', '--', '.');
  const tree = await git('write-tree');
  if (previous) {
    await git('fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', 'origin', ref);
    if ((await git('rev-parse', 'FETCH_HEAD')) !== previous) throw new GitConflict();
    if ((await git('rev-parse', 'FETCH_HEAD^{tree}')) === tree) return previous;
  }
  const commit = await git(
    'commit-tree',
    tree,
    ...(previous ? ['-p', previous] : []),
    '-m',
    'Publish MCPHub marketplace',
  );
  await git('push', '--force-with-lease=' + ref + ':' + previous, 'origin', commit + ':' + ref);
  return commit;
}

export interface RunGitMarketplaceOptions extends PublishTreeOptions {
  proxy?: string;
  env?: NodeJS.ProcessEnv;
}

export async function runGitMarketplace(
  target: GitMarketplaceTarget,
  token: string,
  files?: ReadonlyMap<string, Buffer>,
  options?: RunGitMarketplaceOptions,
) {
  validateTarget(target);
  const url = new URL(target.repository);
  const proxyUrl = resolveProxyUrlForTarget(url, options?.proxy ?? 'direct', options?.env ?? process.env);
  let address = url.hostname;
  if (!proxyUrl) {
    await assertSafeUrl(url.href, {
      lookup: async (host) => {
        const ips = (await lookup(host, { all: true })).map((r) => r.address);
        address = ips[0];
        return ips;
      },
    });
  }
  const dir = await mkdtemp(join(tmpdir(), 'mcphub-git-'));
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'https',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CEILING_DIRECTORIES: dirname(dir),
    };
    const git: GitCommand = async (...args) =>
      (
        await exec('git', args, { cwd: dir, env, timeout: 60000, maxBuffer: 1024 * 1024 })
      ).stdout.trim();
    if (!proxyUrl && !(await git('help', '--config')).includes('http.curloptResolve'))
      throw new Error('Git must support http.curloptResolve');
    // Keep credentials out of argv, Git config files, and repository URLs.
    const config: Record<string, string> = {
      'user.name': 'MCPHub',
      'user.email': 'mcphub@localhost',
      'remote.origin.url': url.href,
      'http.followRedirects': 'false',
      ...(proxyUrl
        ? { 'http.proxy': proxyUrl }
        : {
            'http.curloptResolve':
              url.hostname +
              ':' +
              (url.port || '443') +
              ':' +
              (address.includes(':') ? '[' + address + ']' : address),
          }),
      'http.extraHeader':
        'Authorization: Basic ' + Buffer.from(target.username + ':' + token).toString('base64'),
    };
    env.GIT_CONFIG_COUNT = String(Object.keys(config).length);
    Object.entries(config).forEach(([key, value], i) => {
      env['GIT_CONFIG_KEY_' + i] = key;
      env['GIT_CONFIG_VALUE_' + i] = value;
    });
    return await publishTree(git, target, dir, files, options);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
