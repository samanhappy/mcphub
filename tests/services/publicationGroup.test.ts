jest.mock('openid-client', () => ({}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import {
  resolvePublicationGroup,
  resolveRouteGroup,
} from '../../src/services/publicationGroup.js';
import { RequestContextService } from '../../src/services/requestContextService.js';

const groupA = '11111111-1111-4111-8111-111111111111';
const groupC = '33333333-3333-4333-8333-333333333333';

let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-publication-group-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({
      mcpServers: { 'srv-a': { type: 'stdio', command: 'node', args: ['-e', ''] } },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
      groups: [
        {
          id: groupA,
          name: 'private-a',
          owner: 'admin',
          visibility: 'private',
          skillsDelivery: 'both',
          servers: ['srv-a'],
        },
        {
          id: groupC,
          name: 'public-c',
          owner: 'admin',
          visibility: 'public',
          skillsDelivery: 'both',
          servers: ['srv-a'],
        },
      ],
      bearerKeys: [
        {
          id: 'sys-groups',
          name: 'sys-groups',
          token: 'sys-groups-key',
          kind: 'system',
          enabled: true,
          accessType: 'groups',
          allowedGroups: ['private-a'],
        },
        {
          id: 'sys-servers',
          name: 'sys-servers',
          token: 'sys-servers-key',
          kind: 'system',
          enabled: true,
          accessType: 'servers',
          allowedServers: ['srv-a'],
        },
      ],
      systemConfig: { routing: { enableBearerAuth: true } },
    }),
  );
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  jest.spyOn(process, 'cwd').mockReturnValue(directory);
});

afterAll(() => {
  jest.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
  if (previousPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = previousPath;
});

const withContext = <T>(
  context: Parameters<typeof RequestContextService.prototype.runWithCustomRequestContext>[0],
  action: () => Promise<T>,
) => RequestContextService.getInstance().runWithCustomRequestContext(context, action);

it('grants a key that names the group and denies a server-containment key', async () => {
  await withContext({ headers: {}, keyId: 'sys-groups' }, async () => {
    expect((await resolvePublicationGroup('private-a'))?.id).toBe(groupA);
  });
  await withContext({ headers: {}, keyId: 'sys-servers' }, async () => {
    expect(await resolvePublicationGroup('private-a')).toBeNull();
  });
});

it('treats a hosted key as authorized by its route admission', async () => {
  // Hosted keys carry a control-plane key id that never resolves locally.
  await withContext(
    {
      headers: {},
      keyId: 'hosted-api-key-id',
      authMethod: 'hosted_key',
      hostedAuth: { userId: 'hosted-user', apiKeyId: 'hosted-api-key-id' } as never,
    },
    async () => {
      expect((await resolvePublicationGroup('private-a'))?.id).toBe(groupA);
    },
  );
});

it('fails closed when the recorded key cannot be resolved', async () => {
  await withContext({ headers: {}, keyId: 'deleted-key' }, async () => {
    expect(await resolvePublicationGroup('private-a')).toBeNull();
    // A public group must not fall back to the keyless rule for a lost key.
    expect(await resolvePublicationGroup('public-c')).toBeNull();
  });
});

it('keeps requiring a user for a private group when no key is presented', async () => {
  await withContext({ headers: {} }, async () => {
    expect(await resolvePublicationGroup('private-a')).toBeNull();
  });
});

it('keeps the route group for callers without a publication grant', async () => {
  await withContext({ headers: {}, keyId: 'sys-servers' }, async () => {
    expect((await resolveRouteGroup('public-c'))?.id).toBe(groupC);
    expect(await resolvePublicationGroup('public-c')).toBeNull();
  });
});
