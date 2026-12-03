import { readFileSync } from 'node:fs';
import { DataSource } from 'typeorm';
import { BuiltinPrompt } from '../../src/db/entities/BuiltinPrompt.js';
import { BuiltinResource } from '../../src/db/entities/BuiltinResource.js';
import { BuiltinPromptDaoDbImpl } from '../../src/dao/BuiltinPromptDaoDbImpl.js';
import { BuiltinResourceDaoDbImpl } from '../../src/dao/BuiltinResourceDaoDbImpl.js';

let mockSource: DataSource;
jest.mock('../../src/db/connection.js', () => ({ getAppDataSource: () => mockSource }));

(process.env.MCPHUB_TEST_PG_PORT ? describe : describe.skip)(
  'built-in publication in PostgreSQL',
  () => {
    beforeAll(async () => {
      mockSource = new DataSource({
        type: 'postgres',
        host: '127.0.0.1',
        port: Number(process.env.MCPHUB_TEST_PG_PORT),
        username: 'mcphub_test',
        password: 'mcphub_test',
        database: 'mcphub_test',
        entities: [BuiltinPrompt, BuiltinResource],
        synchronize: true,
      });
      await mockSource.initialize();
    });
    afterAll(async () => {
      if (mockSource?.isInitialized) await mockSource.destroy();
    });
    it('upgrades legacy rows and preserves independent simultaneous edits', async () => {
      const prompts = new BuiltinPromptDaoDbImpl();
      const resources = new BuiltinResourceDaoDbImpl();
      const prompt = await prompts.create({ name: 'publication-test', template: 'original' });
      const resource = await resources.create({ uri: 'test://publication', content: 'original' });
      try {
        await mockSource.query('ALTER TABLE builtin_prompts DROP COLUMN "groupIds"');
        await mockSource.query('ALTER TABLE builtin_resources DROP COLUMN "groupIds"');
        await mockSource.query(
          readFileSync('docs/migrations/0015-builtin-publication.sql', 'utf8'),
        );
        for (const [dao, id] of [
          [prompts, prompt.id],
          [resources, resource.id],
        ] as const) {
          expect((await dao.findById(id))?.groupIds).toBeNull();
          await Promise.all([
            dao.setGroupLink(id, 'A', true),
            dao.setGroupLink(id, 'B', true),
            dao.update(id, { enabled: false }),
          ]);
          const row = await dao.findById(id);
          expect(row?.groupIds?.sort()).toEqual(['A', 'B']);
          expect(row?.enabled).toBe(false);
          await dao.setGroupLink(id, 'A', false);
          await dao.setGroupLink(id, 'B', false);
          expect((await dao.findById(id))?.groupIds).toEqual([]);
        }
      } finally {
        await prompts.delete(prompt.id);
        await resources.delete(resource.id);
      }
    });
  },
);
