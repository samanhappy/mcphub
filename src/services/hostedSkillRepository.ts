import type { RepositorySkill, SkillRepositoryScan, SkippedSkill } from '../types/hostedSkill.js';
import { RequestContextService } from './requestContextService.js';
import {
  installedSkillNames,
  readFrontmatter,
  SkillInputError,
  validateSkillPath,
} from './hostedSkillCatalog.js';
import {
  isRepository,
  openGitHubTree,
  type TreeItem,
  validateGitHubSkillFiles,
  withSkillProxy,
} from './hostedSkillImport.js';

const MAX_URL_LENGTH = 4096;
const MAX_SKILLS = 500;
const MAX_MANIFESTS = 1000;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_READS = 8;
const MANIFEST = 'SKILL.md';
const vendor = /(?:^|\/)(?:node_modules|\.git|__MACOSX)(?:\/|$)/i;
const agentFolder =
  /^\.?(amp|antigravity|codex|cursor|droid|gemini|grok|kiro|openclaw|opencode|windsurf)$/i;
const maintainer = /^\.(?:claude|agents|gemini|opencode)\/skills\//;
const join = (dir: string, file: string) => (dir ? dir + '/' + file : file);
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const leaf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

function parseSource(input: unknown, override: unknown) {
  const invalid = new SkillInputError('Enter a public GitHub repository, tree or SKILL.md URL');
  if (typeof input !== 'string' || input.length > MAX_URL_LENGTH) throw invalid;
  // Parse the original segments before URL normalization can erase encoded dot segments.
  const match = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^?#\\]+)$/i.exec(input.trim());
  if (!match) throw invalid;
  let parts: string[];
  try {
    parts = match[1].replace(/\/$/, '').split('/').map(decodeURIComponent);
  } catch {
    throw invalid;
  }
  const [owner, name, page, urlRef, ...directory] = parts;
  const repo = name?.replace(/\.git$/i, '');
  if (!repo || !isRepository(owner, repo)) throw invalid;
  if (parts.length !== 2) {
    if (!urlRef || (page !== 'tree' && page !== 'blob')) throw invalid;
    if (page === 'blob' && directory.pop() !== MANIFEST) throw invalid;
    if (override !== undefined && urlRef !== override)
      throw new SkillInputError('Conflicting GitHub refs');
  }
  const ref = override === undefined ? (urlRef ?? 'HEAD') : override;
  if (typeof ref !== 'string' || !ref || /\s/.test(ref)) throw invalid;
  validateSkillPath(ref);
  if (directory.some((part) => !part || part.includes('/'))) throw invalid;
  const path = directory.join('/');
  if (path) validateSkillPath(path);
  return { repo: owner + '/' + repo, ref, path, directory };
}

type Candidate = {
  path: string;
  files: TreeItem[];
  tooling: boolean;
  rank: number[];
};

function rank(path: string, tooling: boolean, plugins: Set<string>) {
  const folders = parent(path).split('/');
  let plugin = plugins.has(path) || folders.includes('.claude');
  for (let i = path.indexOf('/'); !plugin && i !== -1; i = path.indexOf('/', i + 1)) {
    plugin = plugins.has(path.slice(0, i));
  }
  return [
    Number(folders.some((part) => agentFolder.test(part))),
    Number(tooling),
    Number(!plugin),
    Number(!folders.includes('skills')),
    path.split('/').length,
  ];
}

function linkCode(item: TreeItem) {
  if (item.mode === '120000') return 'symlink';
  if (item.type === 'commit' || item.mode === '160000') return 'submodule';
}

/** Index manifests first so tree ordering cannot change which outermost Skill owns a file. */
export function discoverRepositorySkills(tree: TreeItem[], path = '', hasPlugin = false) {
  const roots = new Set<string>();
  const plugins = new Set<string>();
  const skipped: SkippedSkill[] = [];
  let shipsSkills = hasPlugin;
  for (const entry of tree) {
    const full = join(path, entry.path);
    if (vendor.test(full) || linkCode(entry)) continue;
    if (entry.type === 'blob' && leaf(entry.path) === MANIFEST) {
      roots.add(parent(entry.path));
      if (/^skills\/[^/]+\/SKILL\.md$/.test(full)) shipsSkills = true;
    }
    if (
      full.includes('/.claude-plugin/') ||
      full.startsWith('.claude-plugin/') ||
      (entry.type === 'tree' && leaf(full) === '.claude-plugin')
    )
      shipsSkills = true;
    if (entry.type === 'blob' && full.endsWith('/.claude-plugin/plugin.json')) {
      plugins.add(parent(parent(full)));
    }
  }

  if (!path && roots.size > 1 && roots.delete('')) {
    skipped.push({
      path: '',
      code: 'root_covers_repository',
      message: 'The root Skill would include other Skills',
    });
  }

  const candidates = new Map<string, Candidate>();
  let manifestCount = 0;
  let manifestBytes = 0;
  for (const entry of tree) {
    if (entry.type === 'tree') continue;
    const file = entry.path;
    let root = roots.has('') ? '' : undefined;
    for (let i = file.indexOf('/'); root === undefined && i !== -1; i = file.indexOf('/', i + 1)) {
      const prefix = file.slice(0, i);
      if (roots.has(prefix)) root = prefix;
    }
    const full = join(path, file);
    if (root === undefined && vendor.test(full)) continue;
    // Count before excluding invalid candidates or a root that would cover the repository.
    if (leaf(file) === MANIFEST && entry.type === 'blob' && !linkCode(entry)) {
      manifestCount++;
      if (Number.isSafeInteger(entry.size) && entry.size > 0) manifestBytes += entry.size;
    }
    if (root === undefined) {
      const name = leaf(file);
      const code = linkCode(entry);
      if (code) {
        if (name === 'skills' || name === MANIFEST || leaf(parent(full)) === 'skills') {
          skipped.push({ path: full, code, message: 'Cannot import a Git ' + code });
        }
      } else if (name !== MANIFEST && name.toLowerCase() === MANIFEST.toLowerCase()) {
        skipped.push({
          path: full,
          code: 'manifest_misnamed',
          message: 'The manifest must be named SKILL.md',
        });
      }
      continue;
    }
    let candidate = candidates.get(root);
    if (!candidate) {
      const dir = root ? join(path, root) : path;
      const rankedTooling = shipsSkills && maintainer.test(dir);
      // A narrow scan may hide the shipping signal; uncheck maintainer paths without changing rank.
      const tooling = rankedTooling || (Boolean(path) && maintainer.test(dir));
      candidate = { path: dir, files: [], tooling, rank: rank(dir, rankedTooling, plugins) };
      candidates.set(root, candidate);
    }
    // Include all files inside a Skill, even vendored files, exactly as single import does.
    candidate.files.push(root ? { ...entry, path: file.slice(root.length + 1) } : entry);
  }
  return { candidates: [...candidates.values()], skipped, manifestCount, manifestBytes };
}

function checkLimit(label: string, count: number, limit: number) {
  if (count > limit)
    throw new SkillInputError(
      'Found ' + count + ' ' + label + ' (limit ' + limit + '). Scan a smaller folder.',
    );
}

function skip(skipped: SkippedSkill[], path: string, error: unknown) {
  if (!(error instanceof SkillInputError)) throw error;
  skipped.push({ path, code: error.skipCode ?? 'unsafe_entry', message: error.message });
}

function preference(a: Candidate, b: Candidate) {
  for (let i = 0; i < a.rank.length; i++) {
    if (a.rank[i] !== b.rank[i]) return a.rank[i] - b.rank[i];
  }
  return byPath(a, b);
}

export async function scanSkillRepository(
  input: unknown,
  override?: unknown,
): Promise<SkillRepositoryScan> {
  // Direct scans must use the same read-only proxy lookup as the HTTP preview.
  return RequestContextService.getInstance().runAsReadOnlyPreview(() => scan(input, override));
}

async function scan(input: unknown, override?: unknown): Promise<SkillRepositoryScan> {
  const { repo: requestedRepo, ref, path, directory } = parseSource(input, override);
  return withSkillProxy(async (dispatcher) => {
    const { repo, tree, commit, readFile, hasPlugin } = await openGitHubTree(
      requestedRepo,
      ref,
      directory,
      dispatcher,
      true,
    );
    const { candidates, skipped, manifestCount, manifestBytes } = discoverRepositorySkills(
      tree,
      path,
      hasPlugin,
    );
    checkLimit('Skills', candidates.length, MAX_SKILLS);
    checkLimit('manifests', manifestCount, MAX_MANIFESTS);
    checkLimit('manifest bytes', manifestBytes, MAX_MANIFEST_BYTES);
    const pending: { candidate: Candidate; size: number; manifests: TreeItem[] }[] = [];
    const downloads: TreeItem[] = [];
    for (const candidate of candidates) {
      const manifests = candidate.files.filter((file) => leaf(file.path) === MANIFEST);
      try {
        if (candidate.path) validateSkillPath(candidate.path);
        const size = validateGitHubSkillFiles(candidate.files);
        pending.push({ candidate, size, manifests });
        const relative = candidate.path.slice(path ? path.length + 1 : 0);
        for (const file of manifests) {
          downloads.push({ ...file, path: join(relative, file.path) });
        }
      } catch (error) {
        skip(skipped, candidate.path, error);
      }
    }

    // A transport or integrity error aborts the scan. Only invalid Skill content is skippable.
    const bytes = new Map<string, Buffer>();
    let next = 0;
    async function readManifests() {
      while (next < downloads.length) {
        const file = downloads[next++];
        bytes.set(join(path, file.path), await readFile(file));
      }
    }
    await Promise.all(Array.from({ length: Math.min(downloads.length, MAX_READS) }, readManifests));

    const installed = installedSkillNames();
    const winners = new Map<string, { path: string; files: Map<string, string> }>();
    const skills: RepositorySkill[] = [];
    for (const { candidate, size, manifests } of pending.sort((a, b) =>
      preference(a.candidate, b.candidate),
    )) {
      const { path: dir, tooling, files } = candidate;
      try {
        const { name, description } = readFrontmatter(
          bytes.get(join(dir, MANIFEST))!,
          dir ? leaf(dir) : null,
        );
        for (const file of manifests) {
          if (file.path === MANIFEST) continue;
          try {
            readFrontmatter(bytes.get(join(dir, file.path))!, leaf(parent(file.path)));
          } catch (error) {
            if (!(error instanceof SkillInputError)) throw error;
            throw new SkillInputError(
              join(dir, file.path) + ': ' + error.message,
              'nested_invalid',
            );
          }
        }
        const kept = winners.get(name);
        if (kept) {
          const keptPath = kept.path;
          const identical =
            files.length === kept.files.size &&
            files.every((file) => kept.files.get(file.path) === file.sha);
          skipped.push({
            path: dir,
            code: 'duplicate_name',
            message: 'Another copy of ' + name + ' was selected',
            keptPath,
            identical,
          });
          continue;
        }
        winners.set(name, {
          path: dir,
          files: new Map(files.map((file) => [file.path, file.sha])),
        });
        skills.push({
          path: dir,
          name,
          description,
          fileCount: files.length,
          size,
          conflict: installed.has(name),
          tooling,
        });
      } catch (error) {
        skip(skipped, dir, error);
      }
    }
    return { repo, ref, path, commit, skills: skills.sort(byPath), skipped: skipped.sort(byPath) };
  });
}
