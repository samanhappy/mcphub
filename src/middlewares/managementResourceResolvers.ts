import type { Request } from 'express';
import { getBearerKeyDao, getGroupDao, getServerDao } from '../dao/index.js';
import { findOAuthClientById } from '../models/OAuth.js';
import { DataService } from '../services/dataService.js';
import { readSkillSnapshotById } from '../services/hostedSkillCatalog.js';
import type { AuthorizationResource } from '../services/authorization/types.js';
import type { HostedSkill } from '../types/hostedSkill.js';
import type { IUser } from '../types/index.js';

/**
 * Resource resolvers for management gates. They load only the ownership and
 * visibility metadata the authorization decision needs — never secrets — and
 * return undefined when the target does not exist so the gate fails closed.
 */

const isMalformedIdentifierError = (error: unknown): boolean => {
  const code = (error as { code?: unknown; driverError?: { code?: unknown } } | null)?.code;
  const driverCode = (error as { driverError?: { code?: unknown } } | null)?.driverError?.code;
  // PostgreSQL raises 22P02 (invalid_text_representation) for a non-uuid value
  // in a uuid column. Any other failure is an infrastructure fault and must
  // surface as an authorization failure rather than as "no such row".
  return code === '22P02' || driverCode === '22P02';
};

const findByIdOrUndefined = async <T>(
  findById: (id: string) => Promise<T | null | undefined>,
  id: string,
): Promise<T | undefined> => {
  try {
    return (await findById(id)) ?? undefined;
  } catch (error) {
    if (isMalformedIdentifierError(error)) {
      return undefined;
    }
    throw error;
  }
};

/**
 * Mirrors the data-plane visibility rules so a target the caller cannot see
 * reads as absent. Without it the gate answers 403 for a target that exists and
 * 404 for one that does not, which lets any authenticated caller confirm the
 * existence of a private resource by name.
 */
const isVisibleTo = (
  candidate: {
    owner?: string;
    visibility?: string;
    sharedWithUsers?: readonly string[];
    sharedWithUserGroups?: readonly string[];
  },
  user?: IUser,
): boolean => {
  if (!user?.username) {
    return false;
  }
  if (user.isAdmin) {
    return true;
  }
  return new DataService().filterData([candidate], user).length > 0;
};

const groupResource = async (
  id: string,
  user?: IUser,
): Promise<Partial<AuthorizationResource> | undefined> => {
  const group = await findByIdOrUndefined((key) => getGroupDao().findById(key), id);
  if (!group) {
    return undefined;
  }
  const legacy = {
    owner: group.owner,
    visibility: group.visibility,
    sharedWithUsers: group.sharedWithUsers,
    sharedWithUserGroups: group.sharedWithUserGroups,
  };
  // Mirrors canAccessGroupRoute: a group without visibility is the explicit
  // legacy routing state and stays reachable through the directory.
  if (legacy.visibility != null && !isVisibleTo(legacy, user)) {
    return undefined;
  }
  return {
    type: 'group',
    id: group.id,
    name: group.name,
    legacy,
  };
};

const serverResource = async (
  name: string,
  user?: IUser,
): Promise<Partial<AuthorizationResource> | undefined> => {
  const server = await findByIdOrUndefined((key) => getServerDao().findById(key), name);
  if (!server) {
    return undefined;
  }
  const legacy = {
    owner: server.owner,
    visibility: server.visibility,
    sharedWithUsers: server.sharedWithUsers,
    sharedWithUserGroups: server.sharedWithUserGroups,
  };
  // Mirrors server.discover: a server the directory hides from the caller must
  // not become discoverable through the management gate.
  if (!isVisibleTo(legacy, user)) {
    return undefined;
  }
  return {
    type: 'server',
    ...(server.id ? { id: server.id } : {}),
    name: server.name,
    ...(server.id ? { serverId: server.id } : {}),
    ...(server.name ? { serverName: server.name } : {}),
    legacy,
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
    legacy: { owner: key.owner, ...(key.kind ? { keyKind: key.kind } : {}) },
  };
};

const oauthClientResource = async (
  clientId: string,
): Promise<Partial<AuthorizationResource> | undefined> => {
  const client = await findByIdOrUndefined((id) => findOAuthClientById(id), clientId);
  if (!client) {
    return undefined;
  }
  return {
    type: 'oauth_client',
    id: client.clientId,
    name: client.name,
    legacy: { owner: client.owner },
  };
};

// Applies the same visibility rule as canViewSkillForUser so a Skill the caller
// cannot see reads as absent instead of turning the gate into an existence
// oracle.
const canViewSkill = (skill: HostedSkill, user?: IUser): boolean =>
  isVisibleTo(
    {
      owner: skill.owner,
      visibility: skill.visibility,
      sharedWithUsers: skill.sharedWithUsers,
      sharedWithUserGroups: skill.sharedWithUserGroups,
    },
    user,
  );

const skillResource = (
  id: string,
  user?: IUser,
): Partial<AuthorizationResource> | undefined => {
  const snapshot = readSkillSnapshotById(id);
  if (!snapshot || !canViewSkill(snapshot.skill, user)) {
    return undefined;
  }
  return {
    type: 'skill',
    id: snapshot.skill.id,
    name: snapshot.skill.name,
    legacy: { owner: snapshot.skill.owner },
  };
};

export const resolveGroupFromParams =
  (param = 'id') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    groupResource(String(req.params[param] ?? ''), (req as any).user as IUser | undefined);

export const resolveServerFromParams =
  (param = 'name') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    serverResource(String(req.params[param] ?? ''), (req as any).user as IUser | undefined);

export const resolveBearerKeyFromParams =
  (param = 'id') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    bearerKeyResource(String(req.params[param] ?? ''));

export const resolveOAuthClientFromParams =
  (param = 'clientId') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    oauthClientResource(String(req.params[param] ?? ''));

export const resolveSkillFromParams =
  (param = 'id') =>
  async (req: Request): Promise<Partial<AuthorizationResource> | undefined> =>
    skillResource(String(req.params[param] ?? ''), (req as any).user as IUser | undefined);
