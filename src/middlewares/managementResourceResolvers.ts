import type { Request } from 'express';
import { getBearerKeyDao, getGroupDao, getServerDao } from '../dao/index.js';
import { findOAuthClientById } from '../models/OAuth.js';
import { readSkillSnapshotById } from '../services/hostedSkillCatalog.js';
import type { AuthorizationResource } from '../services/authorization/types.js';

/**
 * Resource resolvers for management gates. They load only the ownership and
 * visibility metadata the authorization decision needs — never secrets — and
 * return undefined when the target does not exist so the gate fails closed.
 */

/**
 * Reads a row by primary key, treating a rejected identifier as "no such row".
 * PostgreSQL-backed tables keyed by uuid raise on a non-uuid identifier, and a
 * malformed id must read as absent rather than as an authorization failure.
 */
const findByIdOrUndefined = async <T>(
  findById: (id: string) => Promise<T | null | undefined>,
  id: string,
): Promise<T | undefined> => {
  try {
    return (await findById(id)) ?? undefined;
  } catch {
    return undefined;
  }
};

const groupResource = async (id: string): Promise<Partial<AuthorizationResource> | undefined> => {
  const groupDao = getGroupDao();
  const group =
    (await findByIdOrUndefined((key) => groupDao.findById(key), id)) ??
    (await findByIdOrUndefined((key) => groupDao.findByName(key), id));
  if (!group) {
    return undefined;
  }
  return {
    type: 'group',
    id: group.id,
    name: group.name,
    legacy: {
      owner: group.owner,
      visibility: group.visibility,
      sharedWithUsers: group.sharedWithUsers,
      sharedWithUserGroups: group.sharedWithUserGroups,
    },
  };
};

const serverResource = async (
  name: string,
): Promise<Partial<AuthorizationResource> | undefined> => {
  const server = await findByIdOrUndefined((key) => getServerDao().findById(key), name);
  if (!server) {
    return undefined;
  }
  return {
    type: 'server',
    id: server.id,
    name: server.name,
    legacy: {
      owner: server.owner,
      visibility: server.visibility,
      sharedWithUsers: server.sharedWithUsers,
      sharedWithUserGroups: server.sharedWithUserGroups,
    },
  };
};

const bearerKeyResource = async (
  id: string,
): Promise<Partial<AuthorizationResource> | undefined> => {
  const key = await findByIdOrUndefined((keyId) => getBearerKeyDao().findById(keyId), id);
  if (!key) {
    return undefined;
  }
  return {
    type: 'key',
    id: key.id,
    name: key.name,
    legacy: { owner: key.owner },
  };
};

export const resolveGroupFromParams =
  (param = 'id') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    groupResource(String(req.params[param] ?? ''));

export const resolveServerFromParams =
  (param = 'name') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    serverResource(String(req.params[param] ?? ''));

export const resolveServerFromServerNameParam =
  (param = 'serverName') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    serverResource(String(req.params[param] ?? ''));

export const resolveBearerKeyFromParams =
  (param = 'id') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    bearerKeyResource(String(req.params[param] ?? ''));

const oauthClientResource = async (
  clientId: string,
): Promise<Partial<AuthorizationResource> | undefined> => {
  const client = await findByIdOrUndefined((id) => findOAuthClientById(id), clientId);
  if (!client) {
    return undefined;
  }
  return {
    type: 'system',
    id: client.clientId,
    name: client.name,
    legacy: { owner: client.owner },
  };
};

export const resolveOAuthClientFromParams =
  (param = 'clientId') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    oauthClientResource(String(req.params[param] ?? ''));

const skillResource = (id: string): Partial<AuthorizationResource> | undefined => {
  const snapshot = readSkillSnapshotById(id);
  if (!snapshot) {
    return undefined;
  }
  return {
    type: 'system',
    id: snapshot.skill.id,
    name: snapshot.skill.name,
    legacy: { owner: snapshot.skill.owner },
  };
};

export const resolveSkillFromParams =
  (param = 'id') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    skillResource(String(req.params[param] ?? ''));
