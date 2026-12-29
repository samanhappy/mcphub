import { BuiltinPromptDaoImpl } from '../../src/dao/BuiltinPromptDao.js';
import { BuiltinResourceDaoImpl } from '../../src/dao/BuiltinResourceDao.js';

describe('built-in prompt and resource updates', () => {
  it('keeps a prompt id when the update body includes a different id', async () => {
    const settings = {
      prompts: [
        { id: 'prompt-a', name: 'a', template: 'a', enabled: true },
        { id: 'prompt-b', name: 'b', template: 'b', enabled: true },
      ],
    };
    const dao = new BuiltinPromptDaoImpl();
    jest.spyOn(dao as any, 'loadSettingsSync').mockReturnValue(settings);
    jest.spyOn(dao as any, 'saveSettingsSync').mockImplementation(() => undefined);

    const updated = await dao.update('prompt-b', { id: 'prompt-a', title: 'renamed' } as any);

    expect(updated?.id).toBe('prompt-b');
    expect(updated?.title).toBe('renamed');
    expect(settings.prompts.map((prompt) => prompt.id)).toEqual(['prompt-a', 'prompt-b']);
    expect(await dao.findById('prompt-b')).toMatchObject({ id: 'prompt-b', name: 'b' });
  });

  it('keeps a resource id when the update body includes a different id', async () => {
    const settings = {
      resources: [
        { id: 'resource-a', uri: 'res://a', content: 'a', enabled: true },
        { id: 'resource-b', uri: 'res://b', content: 'b', enabled: true },
      ],
    };
    const dao = new BuiltinResourceDaoImpl();
    jest.spyOn(dao as any, 'loadSettingsSync').mockReturnValue(settings);
    jest.spyOn(dao as any, 'saveSettingsSync').mockImplementation(() => undefined);

    const updated = await dao.update('resource-b', { id: 'resource-a', name: 'renamed' } as any);

    expect(updated?.id).toBe('resource-b');
    expect(updated?.name).toBe('renamed');
    expect(settings.resources.map((resource) => resource.id)).toEqual(['resource-a', 'resource-b']);
    expect(await dao.findById('resource-b')).toMatchObject({ id: 'resource-b', uri: 'res://b' });
  });
});
