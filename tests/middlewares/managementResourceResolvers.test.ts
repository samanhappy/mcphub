import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockGroupFindById = jest.fn();
const mockServerFindById = jest.fn();
const mockBearerKeyFindById = jest.fn();
const mockFindOAuthClientById = jest.fn();
const mockReadSkillSnapshotById = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getGroupDao: () => ({ findById: (...args: unknown[]) => mockGroupFindById(...args) }),
  getServerDao: () => ({ findById: (...args: unknown[]) => mockServerFindById(...args) }),
  getBearerKeyDao: () => ({ findById: (...args: unknown[]) => mockBearerKeyFindById(...args) }),
}));

jest.mock('../../src/models/OAuth.js', () => ({
  findOAuthClientById: (...args: unknown[]) => mockFindOAuthClientById(...args),
}));

jest.mock('../../src/services/hostedSkillCatalog.js', () => ({
  readSkillSnapshotById: (...args: unknown[]) => mockReadSkillSnapshotById(...args),
}));

import type { Request } from 'express';
import {
  resolveBearerKeyFromParams,
  resolveGroupFromParams,
  resolveOAuthClientFromParams,
  resolveServerFromParams,
  resolveSkillFromParams,
} from '../../src/middlewares/managementResourceResolvers.js';
import type { IUser } from '../../src/types/index.js';

const user = (username: string, isAdmin = false, userGroups: string[] = []): IUser =>
  ({ username, isAdmin, userGroups }) as unknown as IUser;

const makeReq = (params: Record<string, string>, as?: IUser) =>
  ({ params, user: as }) as unknown as Request;

const server = (overrides: Record<string, unknown> = {}) => ({
  id: 'srv-1',
  name: 'github',
  owner: 'alice',
  visibility: 'public',
  ...overrides,
});

describe('management resource resolvers', () => {
  beforeEach(() => {
    // resetAllMocks, not clearAllMocks: a mockResolvedValue/mockRejectedValue left
    // by one case must not become the next case's implementation.
    jest.resetAllMocks();
  });

  describe('server', () => {
    it('resolves a server the caller can see', async () => {
      mockServerFindById.mockResolvedValue(server());
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('bob'))),
      ).resolves.toMatchObject({ type: 'server', id: 'srv-1', serverId: 'srv-1', serverName: 'github' });
    });

    it('reads a server the caller cannot see as absent so the gate is not an existence oracle', async () => {
      mockServerFindById.mockResolvedValue(server({ visibility: 'private' }));
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('bob'))),
      ).resolves.toBeUndefined();
    });

    it('still resolves a private server for its owner', async () => {
      mockServerFindById.mockResolvedValue(server({ visibility: 'private' }));
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('alice'))),
      ).resolves.toMatchObject({ type: 'server' });
    });

    it('still resolves a private server for an administrator', async () => {
      mockServerFindById.mockResolvedValue(server({ visibility: 'private' }));
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('root', true))),
      ).resolves.toMatchObject({ type: 'server' });
    });

    it('resolves a server shared with the caller through a user group', async () => {
      mockServerFindById.mockResolvedValue(
        server({ visibility: 'group', sharedWithUserGroups: ['devs'] }),
      );
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('bob', false, ['devs']))),
      ).resolves.toMatchObject({ type: 'server' });
    });

    it('reads a server with no visibility as absent, mirroring server.discover', async () => {
      // Hand-written mcp_settings.json commonly leaves visibility unset. Copying
      // the group special case here would re-open the oracle for those servers.
      mockServerFindById.mockResolvedValue(server({ visibility: undefined }));
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('bob'))),
      ).resolves.toBeUndefined();
    });

    it('resolves a server with no visibility for its owner', async () => {
      mockServerFindById.mockResolvedValue(server({ visibility: undefined }));
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('alice'))),
      ).resolves.toMatchObject({ type: 'server' });
    });

    it('reads a server as absent when the request carries no principal', async () => {
      mockServerFindById.mockResolvedValue(server());
      await expect(resolveServerFromParams()(makeReq({ name: 'github' }))).resolves.toBeUndefined();
    });

    it('reads a missing server as absent', async () => {
      mockServerFindById.mockResolvedValue(null);
      await expect(
        resolveServerFromParams()(makeReq({ name: 'nope' }, user('bob'))),
      ).resolves.toBeUndefined();
    });

    it('reads a malformed uuid as absent rather than as an authorization failure', async () => {
      mockServerFindById.mockRejectedValue(Object.assign(new Error('invalid input syntax'), { code: '22P02' }));
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('bob'))),
      ).resolves.toBeUndefined();

      mockServerFindById.mockRejectedValue(
        Object.assign(new Error('invalid input syntax'), { driverError: { code: '22P02' } }),
      );
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('bob'))),
      ).resolves.toBeUndefined();
    });

    it('propagates an infrastructure fault so the gate fails closed', async () => {
      mockServerFindById.mockRejectedValue(
        Object.assign(new Error('connection terminated'), { code: '08006' }),
      );
      await expect(
        resolveServerFromParams()(makeReq({ name: 'github' }, user('bob'))),
      ).rejects.toThrow('connection terminated');
    });
  });

  describe('group', () => {
    it('reads a group the caller cannot see as absent', async () => {
      mockGroupFindById.mockResolvedValue({
        id: 'grp-1',
        name: 'team',
        owner: 'alice',
        visibility: 'private',
      });
      await expect(
        resolveGroupFromParams()(makeReq({ id: 'grp-1' }, user('bob'))),
      ).resolves.toBeUndefined();
    });

    it('keeps a group without visibility reachable as the legacy routing state', async () => {
      mockGroupFindById.mockResolvedValue({ id: 'grp-1', name: 'team', owner: 'alice' });
      await expect(
        resolveGroupFromParams()(makeReq({ id: 'grp-1' }, user('bob'))),
      ).resolves.toMatchObject({ type: 'group', id: 'grp-1' });
    });

    it('resolves a public group', async () => {
      mockGroupFindById.mockResolvedValue({
        id: 'grp-1',
        name: 'team',
        owner: 'alice',
        visibility: 'public',
      });
      await expect(
        resolveGroupFromParams()(makeReq({ id: 'grp-1' }, user('bob'))),
      ).resolves.toMatchObject({ type: 'group' });
    });

    it('resolves a group shared with the caller', async () => {
      mockGroupFindById.mockResolvedValue({
        id: 'grp-1',
        name: 'team',
        owner: 'alice',
        visibility: 'group',
        sharedWithUsers: ['bob'],
      });
      await expect(
        resolveGroupFromParams()(makeReq({ id: 'grp-1' }, user('bob'))),
      ).resolves.toMatchObject({ type: 'group' });
    });

    it('resolves the owner’s own private group', async () => {
      mockGroupFindById.mockResolvedValue({
        id: 'grp-1',
        name: 'team',
        owner: 'alice',
        visibility: 'private',
      });
      await expect(
        resolveGroupFromParams()(makeReq({ id: 'grp-1' }, user('alice'))),
      ).resolves.toMatchObject({ type: 'group' });
    });
  });

  describe('bearer key', () => {
    it('carries the key kind so a system key is not self-service for a matching owner', async () => {
      mockBearerKeyFindById.mockResolvedValue({ id: 'key-1', name: 'k', owner: 'alice', kind: 'system' });
      await expect(
        resolveBearerKeyFromParams()(makeReq({ id: 'key-1' }, user('alice'))),
      ).resolves.toMatchObject({ type: 'key', legacy: { owner: 'alice', keyKind: 'system' } });
    });
  });

  describe('oauth client', () => {
    it('reports the oauth_client resource type', async () => {
      mockFindOAuthClientById.mockResolvedValue({ clientId: 'cid', name: 'app', owner: 'alice' });
      await expect(
        resolveOAuthClientFromParams()(makeReq({ clientId: 'cid' }, user('alice'))),
      ).resolves.toMatchObject({ type: 'oauth_client', id: 'cid' });
    });
  });

  describe('skill', () => {
    it('reads a skill the caller cannot see as absent', async () => {
      mockReadSkillSnapshotById.mockReturnValue({
        skill: { id: 'skill-1', name: 's', owner: 'alice', visibility: 'private' },
      });
      await expect(
        resolveSkillFromParams()(makeReq({ id: 'skill-1' }, user('bob'))),
      ).resolves.toBeUndefined();
    });

    it('resolves a skill shared with the caller', async () => {
      mockReadSkillSnapshotById.mockReturnValue({
        skill: {
          id: 'skill-1',
          name: 's',
          owner: 'alice',
          visibility: 'group',
          sharedWithUsers: ['bob'],
        },
      });
      await expect(
        resolveSkillFromParams()(makeReq({ id: 'skill-1' }, user('bob'))),
      ).resolves.toMatchObject({ type: 'skill', id: 'skill-1' });
    });
  });
});
