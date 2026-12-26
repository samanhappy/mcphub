import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearSettingsCache } from '../../src/config/index.js';
import {
  getDaoFactory,
  setDaoFactory,
  JsonFileDaoFactory,
  getUserDao,
  getServerDao,
} from '../../src/dao/DaoFactory.js';
import {
  checkReservedUsername,
  createNewUser,
  deleteUser,
} from '../../src/services/userService.js';
import { isRegistrationUsernameReserved } from '../../src/services/registrationService.js';
import { authorizationService } from '../../src/services/authorizationService.js';

async function withRegistrationSettings(run: () => Promise<void>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-registration-owner-'));
  const settingsPath = path.join(directory, 'settings.json');
  const originalSettingsPath = process.env.MCPHUB_SETTING_PATH;
  const originalFactory = getDaoFactory();
  try {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        users: [
          { username: 'admin', password: 'stored-hash', isAdmin: true },
          { username: 'alice', password: 'stored-hash', isAdmin: false },
        ],
        mcpServers: {
          private: { owner: 'alice', visibility: 'private', url: 'https://example.test/mcp' },
        },
      }),
    );
    process.env.MCPHUB_SETTING_PATH = settingsPath;
    clearSettingsCache();
    setDaoFactory(JsonFileDaoFactory.getInstance());

    await run();
  } finally {
    if (originalSettingsPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
    else process.env.MCPHUB_SETTING_PATH = originalSettingsPath;
    clearSettingsCache();
    setDaoFactory(originalFactory);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

it('keeps a deleted private-server owner unavailable to public registration across reloads', async () => {
  await withRegistrationSettings(async () => {
    expect(await deleteUser('alice')).toBe(true);
    expect(await getUserDao().findByUsername('alice')).toBeNull();
    const server = await getServerDao().findById('private');
    expect(server).toMatchObject({ owner: 'alice', visibility: 'private' });
    // Reclaiming the name would confer these permissions even without admin rights.
    expect(authorizationService.can('server.manage', server!, { username: 'alice' })).toBe(true);
    expect(authorizationService.can('server.invoke', server!, { username: 'alice' })).toBe(true);
    clearSettingsCache();
    expect(await isRegistrationUsernameReserved('alice')).toBe(true);
    expect(await isRegistrationUsernameReserved('new-user')).toBe(false);
  });
});

it('rejects unsafe local names while preserving Unicode usernames', async () => {
  await withRegistrationSettings(async () => {
    for (const username of ['.', '..', 'a/b', 'a\\b', 'a?b', 'a#b', 'a\nb']) {
      expect(checkReservedUsername(username)).toBeTruthy();
      expect(await createNewUser(username, 'Password123!')).toBeNull();
      expect(await getUserDao().findByUsername(username)).toBeNull();
    }
    const username = '张三.test@example.org';
    expect(await createNewUser(username, 'Password123!')).toMatchObject({ username });
    expect(await getUserDao().findByUsername(username)).toMatchObject({ username });
  });
});
