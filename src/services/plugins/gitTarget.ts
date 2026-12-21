import { getGroupDao, getSystemConfigDao } from '../../dao/DaoFactory.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { basename, join } from 'node:path';
import type { GitMarketplaceTarget } from '../../types/gitMarketplace.js';
import { getDataDir } from '../../utils/dataDir.js';
import { decryptCredentialValues, encryptCredentialValues } from '../credentialBindingService.js';
import { GitConflict, InvalidTarget, runGitMarketplace, validateTarget } from './publishers/git.js';

export const validGroupId = (id: string) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const directory = () => join(getDataDir(), 'git-marketplaces');
function file(id: string) {
  if (!validGroupId(id)) throw new InvalidTarget();
  return join(directory(), basename(id) + '.json');
}
interface SavedTarget extends GitMarketplaceTarget {
  encryptedValues: string;
}
const binding = (id: string, target: GitMarketplaceTarget) => ({
  serverName: 'git-marketplace:' + id,
  username: JSON.stringify([target.repository, target.branch, target.username]),
});

export function readTarget(id: string): SavedTarget | undefined {
  try {
    return JSON.parse(fs.readFileSync(file(id), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
export function publicTarget(target?: SavedTarget): GitMarketplaceTarget | null {
  if (!target) return null;
  const { repository, branch, username, revision, commit } = target;
  return { repository, branch, username, revision, commit };
}
async function store(id: string, target: SavedTarget, revision?: string) {
  if (!(await getGroupDao().findById(id)) || readTarget(id)?.revision !== revision)
    throw new GitConflict();
  const path = file(id);
  fs.mkdirSync(directory(), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(target), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, path);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return publicTarget(target);
}
export function removeTarget(id: string) {
  if (validGroupId(id)) fs.rmSync(file(id), { force: true });
}

const busy = new Set<string>();
export async function changeTarget(
  id: string,
  action: 'save' | 'delete' | 'publish',
  input: Partial<GitMarketplaceTarget> & { token?: string; adoptExisting?: boolean },
  beforeChange: () => Promise<unknown>,
  files?: ReadonlyMap<string, Buffer>,
) {
  if (busy.has(id)) throw new GitConflict();
  busy.add(id);
  try {
    const current = readTarget(id);
    if (current?.revision !== input.revision) throw new GitConflict();
    if (action === 'delete') {
      await beforeChange();
      removeTarget(id);
      return null;
    }
    if (action === 'save') {
      const { repository = '', branch = '', username = '', token, adoptExisting } = input;
      const sameRepository = Boolean(current && repository === current.repository);
      const same = sameRepository && branch === current!.branch;
      const target = {
        repository,
        branch,
        username,
        revision: randomUUID(),
        commit: same ? current!.commit : undefined,
      };
      validateTarget(target);
      let effectiveToken: string;
      if ((token === undefined || token === '') && sameRepository && current) {
        ({ token: effectiveToken } = await decryptCredentialValues({
          ...binding(id, current),
          encryptedValues: current.encryptedValues,
          updatedAt: '',
        }));
      } else if (typeof token !== 'string' || !token || token.length > 4096 || /\s/.test(token)) {
        throw new InvalidTarget();
      } else {
        effectiveToken = token;
      }
      const proxy =
        (await getSystemConfigDao().get({ failClosed: true })).install?.gitMarketplaceProxy ??
        'server';
      const commit = await runGitMarketplace(target, effectiveToken, undefined, {
        proxy,
        ...(adoptExisting === true ? { adoptExisting: true } : {}),
      });
      await beforeChange();
      const savedTarget = {
        ...target,
        commit: commit || undefined,
      };
      const identity = binding(id, savedTarget);
      const encryptedValues = await encryptCredentialValues(
        identity.serverName,
        identity.username,
        { token: effectiveToken },
      );
      return await store(id, { ...savedTarget, encryptedValues }, input.revision);
    }
    if (!current || !files) throw new GitConflict();
    const { token } = await decryptCredentialValues({
      ...binding(id, current),
      encryptedValues: current.encryptedValues,
      updatedAt: '',
    });
    await beforeChange();
    const proxy =
      (await getSystemConfigDao().get({ failClosed: true })).install?.gitMarketplaceProxy ??
      'server';
    const commit = await runGitMarketplace(current, token, files, { proxy });
    if (commit === current.commit) return publicTarget(current);
    return await store(id, { ...current, commit, revision: randomUUID() }, current.revision);
  } finally {
    busy.delete(id);
  }
}
