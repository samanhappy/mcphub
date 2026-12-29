import {
  getServerEnvironment,
  expandServerConfig,
  findMissingVariables,
  resolveStdioPath,
} from '../../src/services/serverConfigEnvironment.js';

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findByUsername: async (username: string) =>
      username === 'admin' ? { isAdmin: true } : username === 'member' ? { isAdmin: false } : null,
  }),
}));

describe('server configuration environment boundary', () => {
  const original = process.env;
  beforeEach(() => {
    process.env = { ...original, HUB_SECRET: 'synthetic-hub-secret' };
  });
  afterAll(() => {
    process.env = original;
  });

  it('finds referenced variables without a value for the owner', async () => {
    const config = {
      url: 'https://example.com/${HUB_SECRET}',
      headers: { Key: '${ABSENT}', Own: '${OWN}' },
      env: { OWN: 'user-value' },
    };
    const names = ['HUB_SECRET', 'ABSENT', 'OWN', 'NOT_REFERENCED'];
    expect(await findMissingVariables({ ...config, owner: 'admin' }, names)).toEqual(['ABSENT']);
    // Host variables are not available to servers of regular users.
    expect(await findMissingVariables({ ...config, owner: 'member' }, names)).toEqual([
      'HUB_SECRET',
      'ABSENT',
    ]);
    expect(await findMissingVariables({ env: { ABSENT: '${ABSENT}' } }, names)).toEqual(['ABSENT']);
  });

  it('uses an empty stdio search path when PATH is unset', () => {
    delete process.env.PATH;
    expect(resolveStdioPath()).toBe('');
  });

  it.each(['member', 'deleted-user'])('does not expose process secrets for %s', async (owner) => {
    const config = {
      owner,
      url: 'https://example.com/${HUB_SECRET}',
      env: { COPIED: '${HUB_SECRET}', OWN: 'user-value' },
      headers: { Leak: '${HUB_SECRET}', Indirect: '${COPIED}', Own: '${OWN}' },
    };
    const expanded = await expandServerConfig(config);
    const env = await getServerEnvironment(config);
    expect(JSON.stringify(expanded)).not.toContain('synthetic-hub-secret');
    expect(env.HUB_SECRET).toBeUndefined();
    expect(expanded.headers.Own).toBe('user-value');
  });

  it('preserves authorization fields as literal values', async () => {
    const config = {
      owner: '${ROLE}',
      visibility: 'group' as const,
      sharedWithUsers: ['${ROLE}'],
      env: { ROLE: 'admin', DOLLAR: '$' },
      headers: { Leak: '${DOLLAR}{HUB_SECRET}' },
    };
    const expanded = await expandServerConfig(config);
    expect(expanded.owner).toBe(config.owner);
    expect(expanded.visibility).toBe(config.visibility);
    expect(expanded.sharedWithUsers).toEqual(config.sharedWithUsers);
    expect((await getServerEnvironment(expanded)).HUB_SECRET).toBeUndefined();
  });

  it.each(['admin', undefined])('preserves trusted process expansion for %s', async (owner) => {
    expect(
      (await expandServerConfig({ owner, headers: { Secret: '${HUB_SECRET}' } })).headers.Secret,
    ).toBe('synthetic-hub-secret');
  });
  it('keeps resolved personal credential values literal', async () => {
    const env = await getServerEnvironment({
      owner: 'admin',
      credentialTemplate: [{ target: 'env', name: 'KEY' }],
      env: { KEY: 'literal-${HUB_SECRET}' },
    });
    expect(env.KEY).toBe('literal-${HUB_SECRET}');
  });
  it('keeps credential slot declarations literal, including a trailing prefix space', async () => {
    const credentialTemplate = [
      {
        target: 'headers' as const,
        name: 'Authorization',
        label: '${HUB_SECRET}',
        prefix: 'Bearer ',
      },
    ];
    const expanded = await expandServerConfig({
      owner: 'admin',
      headers: { 'X-Static': '${HUB_SECRET}' },
      credentialTemplate,
    });
    expect(expanded.credentialTemplate).toEqual(credentialTemplate);
    expect(expanded.headers?.['X-Static']).toBe('synthetic-hub-secret');
  });

  it('keeps server and tool tags literal without expanding environment placeholders', async () => {
    const config = {
      owner: 'admin',
      headers: { 'X-Connection': '${HUB_SECRET}' },
      tags: ['${HUB_SECRET}', 'ops'],
      tools: {
        query: {
          enabled: true,
          description: 'Desc ${HUB_SECRET}',
          tags: ['${HUB_SECRET}', 'readonly'],
        },
      },
    };
    const expanded = await expandServerConfig(config);
    expect(expanded.tags).toEqual(['${HUB_SECRET}', 'ops']);
    expect(expanded.tools?.query.tags).toEqual(['${HUB_SECRET}', 'readonly']);
    expect(expanded.tools?.query.description).toBe('Desc synthetic-hub-secret');
    expect(expanded.headers?.['X-Connection']).toBe('synthetic-hub-secret');
  });
});
