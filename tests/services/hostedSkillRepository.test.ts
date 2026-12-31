import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, EnvHttpProxyAgent, ProxyAgent } from 'undici';
import {
  buildSkillSnapshot,
  readFrontmatter,
  saveSkillSnapshot,
  SkillInputError,
} from '../../src/services/hostedSkillCatalog.js';
import {
  discoverRepositorySkills,
  scanSkillRepository,
} from '../../src/services/hostedSkillRepository.js';

let mockProxy: string;
let dataDir: string;
jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: () => ({ get: async () => ({ install: { skillImportProxy: mockProxy } }) }),
}));
jest.mock('../../src/config/index.js', () => ({
  getSettingsPath: () => process.env.MCPHUB_SETTING_PATH,
}));

beforeEach(() => {
  mockProxy = 'direct';
  dataDir = fs.mkdtempSync(join(tmpdir(), 'mcphub-scan-'));
  jest.replaceProperty(process, 'env', {
    ...process.env,
    MCPHUB_DATA_DIR: dataDir,
    MCPHUB_SETTING_PATH: join(dataDir, 'settings.json'),
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const repo = 'test/repo';
const url = `https://github.com/${repo}`;
const api = `https://api.github.com/repos/${repo}`;
const commit = 'a'.repeat(40);
const root = 'b'.repeat(40);
const raw = `https://raw.githubusercontent.com/${repo}/${commit}/`;
const frontmatter = (name: string, description = 'A guide') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n`;

function file(path: string, body = '', mode = '100644') {
  const size = Buffer.byteLength(body);
  const sha = createHash('sha1').update(`blob ${size}\0`).update(body).digest('hex');
  return { path, type: mode === '160000' ? 'commit' : 'blob', mode, sha, size, body };
}

const manifest = (path: string, body = frontmatter(path.split('/').pop()!)) =>
  file(path ? `${path}/SKILL.md` : 'SKILL.md', body);
const folder = (path: string) => ({
  path,
  type: 'tree',
  mode: '040000',
  sha: 'c'.repeat(40),
  size: 0,
});

// Serve only the requested ref, its tree walk and commit-pinned manifests.
function github(
  files: readonly ReturnType<typeof file>[] = [],
  { path = '', ref = 'HEAD', truncated = false, rootFolder = '' } = {},
  read: (body: string) => Response | Promise<Response> = (body) => new Response(body),
) {
  const replies = new Map<string, unknown>();
  replies.set(`${api}/commits/${encodeURIComponent(ref)}`, {
    sha: commit,
    commit: { tree: { sha: root } },
  });
  let treeSha = root;
  for (const [index, part] of path.split('/').filter(Boolean).entries()) {
    const sha = (index + 1).toString(16).padStart(40, '0');
    const tree = [{ ...folder(part), sha }];
    if (index === 0 && rootFolder) tree.push(folder(rootFolder));
    replies.set(`${api}/git/trees/${treeSha}`, { tree, truncated: false });
    treeSha = sha;
  }
  const bodies = new Map<string, string>();
  const directories = new Set<string>();
  const blobs = files.map(({ body, ...entry }) => {
    const parts = entry.path.split('/');
    const name = parts.pop();
    while (parts.length) {
      directories.add(parts.join('/'));
      parts.pop();
    }
    if (name === 'SKILL.md' && entry.mode === '100644') {
      const fullPath = path ? `${path}/${entry.path}` : entry.path;
      bodies.set(raw + fullPath.split('/').map(encodeURIComponent).join('/'), body);
    }
    return entry;
  });
  const tree = [...Array.from(directories, folder), ...blobs];
  replies.set(`${api}/git/trees/${treeSha}?recursive=1`, { tree, truncated });
  return jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const target = String(input);
    if (replies.has(target)) return Response.json(replies.get(target));
    const body = bodies.get(target);
    if (body !== undefined) return read(body);
    throw new Error(`Unexpected GitHub request: ${target}`);
  });
}

describe('GitHub repository preview', () => {
  it.each([
    [url, undefined, 'HEAD', ''],
    [`http://github.com/${repo}/`, undefined, 'HEAD', ''],
    [`github.com/${repo}.git`, 'release', 'release', ''],
    [`https://www.github.com/${repo}.git/`, undefined, 'HEAD', ''],
    [`${url}/tree/main`, undefined, 'main', ''],
    [`${url}/tree/main/kit`, 'main', 'main', 'kit'],
    [`${url}/tree/feat%2Fx/team%20one/kit/`, 'feat/x', 'feat/x', 'team one/kit'],
    [`${url}/blob/main/SKILL.md`, undefined, 'main', ''],
    [`${url}/blob/v1/skills/kit/SKILL.md`, undefined, 'v1', 'skills/kit'],
  ] as const)(
    'resolves %s once and walks only the selected tree',
    async (input, override, ref, path) => {
      const fetch = github([manifest('', frontmatter('kit'))], { ref, path });
      const scan = await scanSkillRepository(input, override);
      expect(scan).toMatchObject({
        repo,
        ref,
        path,
        commit,
        skills: [{ path, name: 'kit' }],
        skipped: [],
      });
      expect(fetch).toHaveBeenCalledTimes(3 + path.split('/').filter(Boolean).length);
    },
  );

  it.each([
    ['https://gitlab.com/test/repo'],
    ['https://github.com.evil.test/test/repo'],
    ['https://user:pass@github.com/test/repo'],
    ['ssh://github.com/test/repo'],
    [`${url}/issues/1`],
    [`${url}/tree/`],
    [`${url}/blob/main/kit/README.md`],
    [`${url}/tree/main/team%2Fkit`],
    [`${url}/tree/main/../kit`],
    [`${url}/tree/main/dir/%2e%2e/kit`],
    [`${url}/tree/main/kit`, 'release'],
    [url, 1],
    [null],
  ] as const)('rejects %s before contacting GitHub', async (input, ref: unknown = undefined) => {
    const fetch = github();
    await expect(scanSkillRepository(input, ref)).rejects.toThrow(SkillInputError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a URL longer than 4096 characters before fetching', async () => {
    const fetch = github();
    const segment = '%61'.repeat(700);
    const input = `${url}/tree/${segment}/${segment}`;
    await expect(scanSkillRepository(input)).rejects.toThrow(SkillInputError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns an empty scan for a repository without Skills', async () => {
    const fetch = github([file('README.md')]);
    expect(await scanSkillRepository(url)).toEqual({
      repo,
      ref: 'HEAD',
      path: '',
      commit,
      skills: [],
      skipped: [],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('stops at the commit lookup for an unknown repository or ref', async () => {
    const fetch = github().mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(scanSkillRepository(url, 'unknown')).rejects.toThrow(SkillInputError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['short commit', { sha: commit.slice(0, 12) }],
    ['different pinned commit', { sha: 'b'.repeat(40) }],
    ['untrusted canonical URL', { url: `https://example.org/repos/new/repo/commits/${commit}` }],
    ['invalid tree', { commit: { tree: { sha: '../tree' } } }],
  ])('stops before fetching an invalid tree or commit (%s)', async (_, change) => {
    const fetch = github().mockResolvedValueOnce(
      Response.json({ sha: commit, commit: { tree: { sha: root } }, ...change }),
    );
    await expect(scanSkillRepository(url, commit)).rejects.toThrow(SkillInputError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('lists conflicts alongside valid and skipped Skills without changing the catalog', async () => {
    const installed = buildSkillSnapshot('kit', { type: 'directory', name: 'kit' }, [
      { path: 'SKILL.md', bytes: Buffer.from(frontmatter('kit', 'Installed version')) },
    ]);
    saveSkillSnapshot(installed);
    const catalog = join(dataDir, 'skills');
    const contents = () =>
      fs
        .readdirSync(catalog, { recursive: true, encoding: 'utf8' })
        .sort()
        .map((name) => {
          const path = join(catalog, name);
          return [name, fs.statSync(path).isFile() ? fs.readFileSync(path) : null];
        });
    const before = contents();
    const guide = manifest('guide', frontmatter('guide', '指南'));
    const script = file('guide/tools/run.sh', 'echo ok', '100755');
    const kit = manifest('kit');
    const fetch = github([kit, manifest('wrong', 'no YAML'), script, guide, file('.mcp.json')]);
    expect(await scanSkillRepository(url)).toEqual({
      repo,
      ref: 'HEAD',
      path: '',
      commit,
      skills: [
        {
          path: 'guide',
          name: 'guide',
          description: '指南',
          fileCount: 2,
          size: guide.size + script.size,
          conflict: false,
          tooling: false,
        },
        {
          path: 'kit',
          name: 'kit',
          description: 'A guide',
          fileCount: 1,
          size: kit.size,
          conflict: true,
          tooling: false,
        },
      ],
      skipped: [
        { path: 'wrong', code: 'frontmatter_missing', message: expect.stringMatching(/[A-Za-z]/) },
      ],
    });
    expect(contents()).toEqual(before);
    expect(fetch.mock.calls.map(([target]) => String(target)).sort()).toEqual([
      `${api}/commits/HEAD`,
      `${api}/git/trees/${root}?recursive=1`,
      `${raw}guide/SKILL.md`,
      `${raw}kit/SKILL.md`,
      `${raw}wrong/SKILL.md`,
    ]);
  });

  it.each([
    ['server', EnvHttpProxyAgent],
    ['direct', Agent],
    ['http://127.0.0.1:8080', ProxyAgent],
  ] as const)(
    'uses the %s import proxy for both API and raw requests',
    async (proxy, dispatcher) => {
      mockProxy = proxy;
      const fetch = github([manifest('kit')]);
      await scanSkillRepository(url);
      expect(fetch).toHaveBeenCalledTimes(3);
      for (const [, options] of fetch.mock.calls) {
        expect(options).toMatchObject({ dispatcher: expect.any(dispatcher) });
        expect(new Headers(options?.headers).has('authorization')).toBe(false);
      }
    },
  );

  it('allows a renamed repository to redirect within the HTTPS GitHub API', async () => {
    const renamed = 'https://api.github.com/repositories/123/commits/HEAD';
    const fetch = github()
      .mockResolvedValueOnce(Response.redirect(renamed, 301))
      .mockResolvedValueOnce(Response.json({ sha: commit, commit: { tree: { sha: root } } }));
    await scanSkillRepository(url);
    expect(fetch.mock.calls.map(([target]) => String(target))).toEqual([
      `${api}/commits/HEAD`,
      renamed,
      `${api}/git/trees/${root}?recursive=1`,
    ]);
    expect(fetch.mock.calls[0][1]?.redirect).toBe('manual');
  });

  it('uses the canonical repository from a redirected commit for the tree, raw files and result', async () => {
    const redirected = 'https://api.github.com/repositories/123/commits/HEAD';
    const canonical = 'https://api.github.com/repos/new/repo';
    const { body, ...entry } = manifest('kit');
    const fetch = github()
      .mockResolvedValueOnce(Response.redirect(redirected, 301))
      .mockResolvedValueOnce(
        Response.json({
          url: `${canonical}/commits/${commit}`,
          sha: commit,
          commit: { tree: { sha: root } },
        }),
      )
      .mockResolvedValueOnce(Response.json({ tree: [folder('kit'), entry], truncated: false }))
      .mockResolvedValueOnce(new Response(body));
    const scan = await scanSkillRepository(url);
    expect(fetch.mock.calls.map(([target]) => String(target))).toEqual([
      `${api}/commits/HEAD`,
      redirected,
      `${canonical}/git/trees/${root}?recursive=1`,
      `https://raw.githubusercontent.com/new/repo/${commit}/kit/SKILL.md`,
    ]);
    expect(fetch.mock.calls[3][1]?.redirect).toBe('error');
    expect(scan).toMatchObject({
      repo: 'new/repo',
      commit,
      skills: [{ path: 'kit' }],
      skipped: [],
    });
  });

  it.each([
    'http://api.github.com/repos/new/repo',
    'https://api.github.com.evil.test/repo',
    'https://api.github.com:8080/repo',
    'https://user:pass@api.github.com/repo',
    'https://raw.githubusercontent.com/test/repo',
  ])('refuses API redirects to %s', async (location) => {
    const fetch = github().mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location } }),
    );
    await expect(scanSkillRepository(url)).rejects.toThrow(SkillInputError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('caps even same-origin API redirects', async () => {
    let hops = 0;
    const fetch = github().mockImplementation(async () => {
      if (++hops > 6) throw new Error('Unbounded redirect chain');
      return Response.redirect(`${api}/redirect/${hops}`, 301);
    });
    await expect(scanSkillRepository(url)).rejects.toThrow(SkillInputError);
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it.each([
    ['HTTP failure', () => new Response(null, { status: 503 })],
    ['network failure', () => Promise.reject(new Error('offline'))],
    [
      'different blob of the same size',
      (body: string) => new Response(body.replace('guide', 'tools')),
    ],
    ['short read', (body: string) => new Response(body.slice(1))],
    ['raw redirect', () => Response.redirect(`${api}/other`, 302)],
  ] as const)('fails the whole scan on a nested manifest %s', async (_, fail) => {
    const fetch = github([manifest('kit'), manifest('kit/guide')], {}, (body) =>
      body.includes('name: guide') ? fail(body) : new Response(body),
    );
    await expect(scanSkillRepository(url)).rejects.toThrow(SkillInputError);
    const nested = fetch.mock.calls.find(
      ([target]) => String(target) === `${raw}kit/guide/SKILL.md`,
    );
    expect(nested?.[1]?.redirect).toMatch(/^(manual|error)$/);
    expect(fetch.mock.calls.map(([target]) => String(target))).not.toContain(`${api}/other`);
  });
});

describe('Skill discovery and validation', () => {
  it('skips a repository root covering other Skills but keeps outermost folders and their files', async () => {
    const fetch = github([
      manifest('', frontmatter('root')),
      manifest('skills/a/sub'),
      manifest('skills/a'),
      file('skills/a/sub/skill.md'),
      manifest('skills/ab'),
    ]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [
        { path: 'skills/a', fileCount: 3 },
        { path: 'skills/ab', fileCount: 1 },
      ],
      skipped: [{ path: '', code: 'root_covers_repository' }],
    });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('treats a selected folder as one Skill including its nested manifests', async () => {
    const path = 'tools/kit';
    github([manifest('sub'), manifest('', frontmatter('kit'))], { ref: 'main', path });
    expect(await scanSkillRepository(`${url}/tree/main/${path}`)).toMatchObject({
      skills: [{ path, name: 'kit', fileCount: 2 }],
      skipped: [],
    });
  });

  it('requires the name to match even at the top of a selected folder', async () => {
    github([manifest('', frontmatter('other'))], { ref: 'main', path: 'kit' });
    expect(await scanSkillRepository(`${url}/tree/main/kit`)).toMatchObject({
      skills: [],
      skipped: [{ path: 'kit', code: 'name_mismatch' }],
    });
  });

  it('ignores vendored paths in any case and flags only misnamed manifests outside Skills', async () => {
    const fetch = github([
      manifest('vendor/Node_Modules/kit'),
      manifest('.GIT/package'),
      manifest('__MacOsX/guide'),
      file('docs/sKiLl.md'),
      manifest('kit'),
      file('kit/examples/skill.md'),
    ]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [{ path: 'kit', fileCount: 2 }],
      skipped: [{ code: 'manifest_misnamed' }],
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['120000', 'symlink'],
    ['160000', 'submodule'],
  ])('never follows %s entries and reports only likely Skill locations', async (mode, code) => {
    const fetch = github(
      ['docs/link', 'tools/skills', 'kit/SKILL.md', 'skills/a', 'other/module'].map((path) =>
        file(path, 'target', mode),
      ),
    );
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [],
      skipped: [{ code }, { code }, { code }],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['.claude', '.agents', '.gemini', '.opencode'])(
    'marks root %s tooling alongside shipped Skills',
    async (tool) => {
      const path = `${tool}/skills/check`;
      github([manifest(path), manifest(`example/${tool}/skills/other`), manifest('skills/kit')]);
      const { skills } = await scanSkillRepository(url);
      expect(skills).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path, tooling: true }),
          expect.objectContaining({ name: 'other', tooling: false }),
          expect.objectContaining({ name: 'kit', tooling: false }),
        ]),
      );
    },
  );

  it('uses the root plugin folder seen on the way to .claude/skills without extra requests', async () => {
    const path = '.claude/skills';
    const fetch = github([manifest('check')], { path, ref: 'main', rootFolder: '.claude-plugin' });
    expect(await scanSkillRepository(`${url}/tree/main/${path}`)).toMatchObject({
      skills: [{ path: '.claude/skills/check', name: 'check', tooling: true }],
      skipped: [],
    });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it.each([true, false])(
    'classifies maintainer Skills with a nested plugin folder present: %s',
    async (plugin) => {
      github([
        manifest('.claude/skills/check'),
        ...(plugin ? [file('kit/.claude-plugin/README.md')] : []),
      ]);
      expect(await scanSkillRepository(url)).toMatchObject({
        skills: [{ name: 'check', tooling: plugin }],
        skipped: [],
      });
    },
  );

  it('keeps a maintainer Skill unchecked for the repository root and .claude/skills at the same commit', async () => {
    const fetch = github([manifest('skills/product'), manifest('.claude/skills/check')]);
    expect(await scanSkillRepository(url)).toMatchObject({
      commit,
      skills: [
        { path: '.claude/skills/check', name: 'check', tooling: true },
        { path: 'skills/product', name: 'product', tooling: false },
      ],
      skipped: [],
    });
    expect(fetch.mock.calls.map(([target]) => String(target)).sort()).toEqual(
      [
        `${api}/commits/HEAD`,
        `${api}/git/trees/${root}?recursive=1`,
        `${raw}.claude/skills/check/SKILL.md`,
        `${raw}skills/product/SKILL.md`,
      ].sort(),
    );
    fetch.mockRestore();
    const subtree = github([manifest('check')], { path: '.claude/skills', ref: 'main' });
    expect(await scanSkillRepository(`${url}/tree/main/.claude/skills`)).toMatchObject({
      commit,
      path: '.claude/skills',
      skills: [{ path: '.claude/skills/check', name: 'check', tooling: true }],
      skipped: [],
    });
    expect(subtree).toHaveBeenCalledTimes(5);
  });

  it('keeps ordinary Skills selected when a skills folder scan cannot see maintainer copies', async () => {
    const fetch = github([manifest('product')], { path: 'skills', ref: 'main' });
    expect(await scanSkillRepository(`${url}/tree/main/skills`)).toMatchObject({
      skills: [{ path: 'skills/product', name: 'product', tooling: false }],
      skipped: [],
    });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each([
    [false, '.claude/skills/kit', '.claude/other/kit', true],
    [true, '.claude/other/kit', '.claude/skills/kit', false],
  ] as const)(
    'ranks .claude copies with a root plugin folder present: %s',
    async (plugin, keptPath, droppedPath, tooling) => {
      github([manifest('skills/kit'), manifest('other/kit')], {
        path: '.claude',
        ref: 'main',
        rootFolder: plugin ? '.claude-plugin' : '',
      });
      expect(await scanSkillRepository(`${url}/tree/main/.claude`)).toMatchObject({
        skills: [{ path: keptPath, name: 'kit', tooling }],
        skipped: [{ path: droppedPath, code: 'duplicate_name', keptPath }],
      });
    },
  );

  it('reports detailed YAML syntax errors for a single Skill without leaking them in preview skips', async () => {
    const markdown = [
      '---',
      'name: demo-skill',
      'description: Give an overview: total count of items.',
      '---',
      '',
    ].join('\n');
    expect(() =>
      buildSkillSnapshot('demo-skill', { type: 'directory', name: 'demo-skill' }, [
        { path: 'SKILL.md', bytes: Buffer.from(markdown) },
      ]),
    ).toThrow(/Invalid SKILL\.md frontmatter:/);
    const fetch = github([manifest('kit', markdown.replace('demo-skill', 'kit')), manifest('good')]);
    const scan = await scanSkillRepository(url);
    expect(scan).toMatchObject({
      skills: [{ name: 'good' }],
      skipped: [{ path: 'kit', code: 'frontmatter_invalid', message: 'Invalid SKILL.md frontmatter' }],
    });
    fetch.mockRestore();
    github([manifest('kit'), manifest('kit/examples/sub', markdown.replace('demo-skill', 'sub'))]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [],
      skipped: [
        {
          path: 'kit',
          code: 'nested_invalid',
          message: 'kit/examples/sub/SKILL.md: Invalid SKILL.md frontmatter',
        },
      ],
    });
  });

  it('keeps the invalid UTF-8 diagnostic when previewing a SKILL.md with a 0xff byte', async () => {
    const bytes = Uint8Array.of(0xff);
    github(
      [
        {
          ...file('kit/SKILL.md', 'x'),
          sha: createHash('sha1').update('blob 1\0').update(bytes).digest('hex'),
        },
      ],
      {},
      () => new Response(bytes),
    );
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [],
      skipped: [
        { path: 'kit', code: 'frontmatter_invalid', message: 'SKILL.md must be valid UTF-8' },
      ],
    });
  });

  it('accepts a repository-root Skill name and still rejects a directory mismatch', async () => {
    expect(readFrontmatter(Buffer.from(frontmatter('root-skill')), null)).toMatchObject({
      name: 'root-skill',
    });
    expect(() => readFrontmatter(Buffer.from(frontmatter('other')), 'kit')).toThrow(
      'Invalid SKILL.md frontmatter or name does not match its directory',
    );
    expect(() =>
      buildSkillSnapshot('kit', { type: 'directory', name: 'kit' }, [
        { path: 'SKILL.md', bytes: Buffer.from(frontmatter('other')) },
      ]),
    ).toThrow('Invalid SKILL.md frontmatter or name does not match its directory');
    const fetch = github([manifest('', frontmatter('root-skill'))]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [{ path: '', name: 'root-skill', tooling: false }],
      skipped: [],
    });
    fetch.mockRestore();
    github([manifest('kit', frontmatter('other'))]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [],
      skipped: [
        {
          path: 'kit',
          code: 'name_mismatch',
          message: 'SKILL.md name does not match its directory',
        },
      ],
    });
  });

  it.each([
    ['frontmatter_missing', 'no frontmatter'],
    ['frontmatter_invalid', '---\nname: [\n---\n'],
    ['name_invalid', frontmatter('Bad Name')],
    ['name_invalid', frontmatter('n'.repeat(65))],
    ['name_mismatch', frontmatter('other')],
    ['description_invalid', frontmatter('kit', '"  "')],
    ['description_invalid', frontmatter('kit', 'd'.repeat(1025))],
  ])('reports %s without discarding a valid sibling', async (code, body) => {
    github([manifest('kit', body), manifest('good')]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [{ name: 'good' }],
      skipped: [{ path: 'kit', code, message: expect.stringMatching(/[A-Za-z]/) }],
    });
  });

  it('reports the failing nested path and skips the whole parent', async () => {
    github([manifest('kit'), manifest('kit/examples/sub', frontmatter('other'))]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [],
      skipped: [
        {
          path: 'kit',
          code: 'nested_invalid',
          message: expect.stringContaining('examples/sub/SKILL.md'),
        },
      ],
    });
  });

  it.each([
    ['unsafe_entry', [file('kit/.mcphub.json')]],
    ['unsafe_entry', [file('kit/a?.txt')]],
    ['unsafe_entry', [file('kit/invalid', '', '100600')]],
    ['too_large', [{ ...file('kit/data'), size: 16 * 1024 * 1024 }]],
    ['too_large', Array.from({ length: 512 }, (_, i) => file(`kit/${i}`))],
  ] as const)('skips a Skill with %s tree entries', async (code, files) => {
    github([manifest('kit'), ...files, manifest('good')]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [{ name: 'good' }],
      skipped: [{ path: 'kit', code }],
    });
  });

  it('accepts exactly 512 files and 16 MiB from metadata without downloading attachments', async () => {
    const kit = manifest('kit');
    const size = 16 * 1024 * 1024;
    const fetch = github([
      kit,
      { ...file('kit/data'), size: size - kit.size },
      ...Array.from({ length: 510 }, (_, i) => file(`kit/${i}`)),
    ]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [{ path: 'kit', fileCount: 512, size }],
      skipped: [],
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('same-named Skills', () => {
  it('prefers a real Claude plugin over ports, unmarked copies and plain skills', async () => {
    const keptPath = 'plugins/kit/skills/a';
    const dropped = ['antigravity/kit/skills/a', 'directory/kit/a', 'skills/a'];
    const fetch = github([
      file('antigravity/kit/.claude-plugin/plugin.json'),
      file('plugins/kit/.claude-plugin/plugin.json'),
      ...[...dropped].reverse().map((path) => manifest(path)),
      manifest(keptPath),
    ]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [{ path: keptPath, name: 'a' }],
      skipped: dropped.map((path) => ({ path, code: 'duplicate_name', keptPath, identical: true })),
    });
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it.each([
    'amp',
    'antigravity',
    'codex',
    'cursor',
    'droid',
    'gemini',
    'grok',
    'kiro',
    'openclaw',
    'opencode',
    'windsurf',
  ])('ranks %s ports last with and without a leading dot', async (tool) => {
    github([manifest(`${tool}/skills/a`), manifest(`.${tool}/skills/a`), manifest('source/lib/a')]);
    expect(await scanSkillRepository(url)).toMatchObject({ skills: [{ path: 'source/lib/a' }] });
  });

  it.each([
    ['source/codex', '.cursor/skills/codex', 'README.md'],
    ['source/a', '.claude/skills/a', '.claude-plugin/marketplace.json'],
    ['.claude/lib/a', 'skills/a', 'README.md'],
    ['skills/a', 'plugin/a', 'plugin/.claude-plugin/README.md'],
    ['deep/skills/a', 'a', 'README.md'],
    ['z/a', 'a/b/a', 'README.md'],
    ['a/a', 'z/a', 'README.md'],
  ])('prefers %s over %s', async (keptPath, path, marker) => {
    github([manifest(path), manifest(keptPath), file(marker)]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [{ path: keptPath }],
      skipped: [{ path, code: 'duplicate_name', keptPath }],
    });
  });

  it('drops broken copies before ranking, and compares relative paths and blob SHAs without extra reads', async () => {
    const keptPath = 'skills/a';
    const fetch = github([
      manifest('.claude/a', frontmatter('wrong')),
      manifest('b/a'),
      file('b/a/readme', 'different'),
      manifest('c/a'),
      file('c/a/other', 'same'),
      file('d/a/readme', 'same'),
      manifest('d/a'),
      manifest(keptPath),
      file('skills/a/readme', 'same'),
    ]);
    expect(await scanSkillRepository(url)).toMatchObject({
      skills: [{ name: 'a', path: keptPath }],
      skipped: [
        { path: '.claude/a', code: 'name_mismatch' },
        { path: 'b/a', code: 'duplicate_name', keptPath, identical: false },
        { path: 'c/a', code: 'duplicate_name', keptPath, identical: false },
        { path: 'd/a', code: 'duplicate_name', keptPath, identical: true },
      ],
    });
    expect(fetch).toHaveBeenCalledTimes(7);
  });

  // A plugin marker belongs to the candidate or an ancestor. Agent names only count as ancestors.
  it.each([
    ['kit', 'skills/kit', ['kit']],
    ['plugins/kit', 'skills/kit', ['plugins/kit']],
    ['plugins/suite/nested/kit', 'skills/kit', ['plugins/suite']],
    ['plugins/suite/deep/kit', 'aaa/kit', ['', 'plugins/suite']],
    ['skills/kit', 'aaa/kit', ['']],
    ['skills/kit', 'aaa/kit', []],
    ['codex', 'cursor/kit/codex', ['cursor/kit']],
    ['docs/cursor', 'amp/kit/cursor', ['amp/kit']],
    ['other/kit', 'ports/windsurf/pkg/kit', ['ports/windsurf/pkg']],
  ] as const)('keeps %s over %s with plugin roots %j', async (keptPath, droppedPath, roots) => {
    const name = keptPath.split('/').pop()!;
    const fetch = github([
      ...roots.map((dir) => file((dir ? dir + '/' : '') + '.claude-plugin/plugin.json', '{}')),
      manifest(droppedPath, frontmatter(name, 'Other copy')),
      manifest(keptPath, frontmatter(name, 'Preferred copy')),
    ]);
    const scan = await scanSkillRepository(url);
    expect(scan.skills).toMatchObject([{ path: keptPath, name, description: 'Preferred copy' }]);
    expect(scan.skipped).toMatchObject([
      { path: droppedPath, code: 'duplicate_name', keptPath, identical: false },
    ]);
    expect(fetch.mock.calls.map(([target]) => String(target)).sort()).toEqual(
      [
        `${api}/commits/HEAD`,
        `${api}/git/trees/${root}?recursive=1`,
        `${raw}${keptPath}/SKILL.md`,
        `${raw}${droppedPath}/SKILL.md`,
      ].sort(),
    );
  });

  it('ranks plugin markers relative to the repository when scanning a subtree', async () => {
    github(
      [
        manifest('skills/kit'),
        manifest('plugins/kit'),
        file('plugins/kit/.claude-plugin/plugin.json'),
      ],
      { path: 'bundle', ref: 'main' },
    );
    expect(await scanSkillRepository(`${url}/tree/main/bundle`)).toMatchObject({
      skills: [{ path: 'bundle/plugins/kit' }],
      skipped: [{ path: 'bundle/skills/kit', keptPath: 'bundle/plugins/kit', identical: false }],
    });
  });

  it('falls back past invalid self and ancestor plugin copies to the best valid winner', async () => {
    const fetch = github([
      file('plugins/suite/.claude-plugin/plugin.json', '{"name":"suite"}'),
      manifest('plugins/suite/kit', frontmatter('kit', '   ')),
      file('self/kit/.claude-plugin/plugin.json', '{"name":"self"}'),
      manifest('self/kit', frontmatter('kit', 'Broken self plugin')),
      file('self/kit/link', 'target', '120000'),
      manifest('skills/kit', frontmatter('kit', 'Valid fallback winner')),
      manifest('other/kit', frontmatter('kit', 'Lower unmarked copy')),
    ]);
    const scan = await scanSkillRepository(url);
    expect(scan.skills).toEqual([
      expect.objectContaining({
        path: 'skills/kit',
        name: 'kit',
        description: 'Valid fallback winner',
      }),
    ]);
    expect(scan.skipped).toEqual([
      expect.objectContaining({
        path: 'other/kit',
        code: 'duplicate_name',
        keptPath: 'skills/kit',
        identical: false,
      }),
      expect.objectContaining({ path: 'plugins/suite/kit', code: 'description_invalid' }),
      expect.objectContaining({ path: 'self/kit', code: 'unsafe_entry' }),
    ]);
    expect(fetch.mock.calls.map(([target]) => String(target)).sort()).toEqual([
      `${api}/commits/HEAD`,
      `${api}/git/trees/${root}?recursive=1`,
      `${raw}other/kit/SKILL.md`,
      `${raw}plugins/suite/kit/SKILL.md`,
      `${raw}skills/kit/SKILL.md`,
    ]);
  });
});

describe('scan limits and GitHub errors', () => {
  const atLimit = Array.from({ length: 500 }, (_, i) => [
    manifest(`s${i}`),
    manifest(`s${i}/sub`),
  ]).flat();

  it('accepts 500 Skills and 1,000 manifests with at most eight reads in flight and one deadline', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    let active = 0;
    let peak = 0;
    const fetch = github(atLimit, {}, async (body) => {
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return new Response(body);
    });
    const scan = await scanSkillRepository(url);
    expect(scan.skills).toHaveLength(500);
    expect(scan.skipped).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1002);
    expect(peak).toBeLessThanOrEqual(8);
    expect(timeout).toHaveBeenCalledWith(45_000);
    const signals = new Set(fetch.mock.calls.map(([, init]) => init?.signal));
    expect(signals).toEqual(new Set([timeout.mock.results[0].value]));
  });

  it.each([
    ['Skills', Array.from({ length: 501 }, (_, i) => manifest(`s${i}`)), /501/, /500/],
    ['manifests', [...atLimit, manifest('s0/extra')], /1,?001/, /1,?000/],
    ['manifests including a skipped root', [...atLimit, manifest('')], /1,?001/, /1,?000/],
    [
      'manifest bytes',
      ['a', 'b'].map((path) => ({ ...manifest(path), size: 9 * 1024 * 1024 })),
      /18\s*MiB|18,?874,?368/i,
      /16\s*MiB|16,?777,?216/i,
    ],
  ] as const)(
    'reports observed and allowed %s before reading any files',
    async (_, files, found, limit) => {
      const fetch = github(files);
      const scan = scanSkillRepository(url);
      await expect(scan).rejects.toThrow(found);
      await expect(scan).rejects.toThrow(limit);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it('rejects the scan before downloading even valid siblings of a 17 MiB manifest', async () => {
    const fetch = github([{ ...manifest('a'), size: 17 * 1024 * 1024 }, manifest('b')]);
    await expect(scanSkillRepository(url)).rejects.toThrow(SkillInputError);
    expect(fetch.mock.calls.map(([target]) => String(target))).toEqual([
      `${api}/commits/HEAD`,
      `${api}/git/trees/${root}?recursive=1`,
    ]);
  });

  it('rejects a truncated tree and recommends scanning a folder', async () => {
    const fetch = github([manifest('a')], { truncated: true });
    await expect(scanSkillRepository(url)).rejects.toThrow(/folder|directory|subtree/i);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([403, 429])(
    'includes the reset time when GitHub quota is exhausted (HTTP %i)',
    async (status) => {
      const reset = Date.parse('2031-01-02T03:04:05Z') / 1000;
      github().mockResolvedValueOnce(
        new Response(null, {
          status,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(reset),
          },
        }),
      );
      await expect(scanSkillRepository(url)).rejects.toThrow(/03:04:05/);
    },
  );

  it('explains other GitHub 429 responses', async () => {
    github().mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(scanSkillRepository(url)).rejects.toThrow(/GitHub.*limit/i);
  });

  it('discovers 10,000 candidate folders in under one second without applying scan limits', () => {
    const tree = Array.from({ length: 10_000 }, (_, i) => [
      folder(`s${i}`),
      manifest(`s${i}`),
    ]).flat();
    const start = performance.now();
    const { candidates, skipped } = discoverRepositorySkills(tree);
    const elapsed = performance.now() - start;
    expect(candidates).toHaveLength(10_000);
    expect(skipped).toEqual([]);
    expect(elapsed).toBeLessThan(1000);
  });
});
