import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Group } from '../../src/db/entities/Group.js';
import { SystemConfig } from '../../src/db/entities/SystemConfig.js';

const postgresTest = process.env.MCPHUB_TEST_PG_PORT ? test : test.skip;

postgresTest('schema setup preserves v1.3.15 settings for old replicas and rollback', async () => {
  const schema = 'rolling_' + randomUUID().replaceAll('-', '');
  const db = await new DataSource({
    type: 'postgres',
    host: '127.0.0.1',
    port: Number(process.env.MCPHUB_TEST_PG_PORT),
    username: 'mcphub_test',
    password: 'mcphub_test',
    database: 'mcphub_test',
    schema,
    entities: [Group, SystemConfig],
  }).initialize();
  try {
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.synchronize();
    // Reproduce the two schema differences independently of the current entity metadata.
    const settings = `"${schema}".system_config`;
    await db.query(`ALTER TABLE "${schema}".groups DROP COLUMN "pluginName"`);
    await db.query(`ALTER TABLE ${settings} ADD COLUMN IF NOT EXISTS "mcpRouter" text`);
    const legacy = JSON.stringify({ enabled: true });
    await db.query(`INSERT INTO ${settings} (id, "mcpRouter") VALUES ('default', $1)`, [legacy]);

    await db.synchronize();
    const groups = db.getRepository(Group);
    await groups.save({ name: 'team', servers: [], pluginName: 'team-plugin' });
    expect((await groups.findOneByOrFail({ name: 'team' })).pluginName).toBe('team-plugin');
    const configs = db.getRepository(SystemConfig);
    const config = await configs.findOneByOrFail({ id: 'default' });
    expect(config).not.toHaveProperty('legacyMcpRouter', expect.anything());
    config.dashboardName = 'Updated';
    await configs.save(config);
    await db.synchronize();
    expect(await db.query(`SELECT "mcpRouter", "dashboardName" FROM ${settings}`)).toEqual([
      { mcpRouter: legacy, dashboardName: 'Updated' },
    ]);

    // An unpatched v1.4.0 setup already removed the column.
    await db.query(`ALTER TABLE ${settings} DROP COLUMN "mcpRouter"`);
    await db.synchronize();
    expect(await db.query(`SELECT "mcpRouter", "dashboardName" FROM ${settings}`)).toEqual([
      { mcpRouter: null, dashboardName: 'Updated' },
    ]);
  } finally {
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).finally(() => db.destroy());
  }
});
