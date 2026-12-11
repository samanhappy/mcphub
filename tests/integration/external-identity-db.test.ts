import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ExternalIdentity } from '../../src/db/entities/ExternalIdentity.js';
import { User } from '../../src/db/entities/User.js';

let mockSource: DataSource;
jest.mock('../../src/db/connection.js', () => ({ getAppDataSource: () => mockSource }));

import { ExternalIdentityDaoDbImpl } from '../../src/dao/ExternalIdentityDaoDbImpl.js';
import { UserRepository } from '../../src/db/repositories/UserRepository.js';

// This suite runs only against an explicitly supplied disposable local database.
const dbSuite = process.env.MCPHUB_TEST_PG_PORT ? describe : describe.skip;

dbSuite('JWT bearer external identities in PostgreSQL', () => {
  beforeAll(async () => {
    const options = {
      type: 'postgres' as const,
      host: '127.0.0.1',
      port: Number(process.env.MCPHUB_TEST_PG_PORT),
      username: 'mcphub_test',
      password: 'mcphub_test',
      database: 'mcphub_test',
    };
    // The users table is synchronized; the link table comes from the documented
    // migration, so the SQL file for DB_SYNCHRONIZE=false deployments is what
    // this suite exercises.
    const setup = new DataSource({ ...options, entities: [User], synchronize: true });
    await setup.initialize();
    await setup.query('DROP TABLE IF EXISTS "oauth_external_identities"');
    await setup.query(
      fs.readFileSync(
        path.join(__dirname, '../../docs/migrations/0019-oauth-external-identities.sql'),
        'utf8',
      ),
    );
    await setup.destroy();

    mockSource = new DataSource({ ...options, entities: [ExternalIdentity, User] });
    await mockSource.initialize();
  });

  afterAll(async () => {
    await mockSource.query('DROP TABLE IF EXISTS "oauth_external_identities"');
    await mockSource.destroy();
  });

  beforeEach(async () => {
    await mockSource.getRepository(ExternalIdentity).clear();
  });

  const binding = (overrides: Partial<ExternalIdentity> = {}) => ({
    id: randomUUID(),
    issuer: 'https://idp.example.com/issuers/a',
    subjectHash: 'a'.repeat(64),
    username: 'alice',
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    ...overrides,
  });

  it('stores a link once per issuer and subject and once per issuer and user', async () => {
    const dao = new ExternalIdentityDaoDbImpl();
    expect(await dao.create(binding())).toBe(true);
    expect(await dao.create(binding({ username: 'bob' }))).toBe(false);
    expect(await dao.create(binding({ subjectHash: 'b'.repeat(64) }))).toBe(false);
    // Another issuer may link the same user and subject hash.
    expect(await dao.create(binding({ issuer: 'https://other.example.com/i' }))).toBe(true);

    const found = await dao.findByIssuerSubject(
      'https://idp.example.com/issuers/a',
      'a'.repeat(64),
    );
    expect(found?.username).toBe('alice');
    expect(await dao.findByIssuerUsername('https://idp.example.com/issuers/a', 'alice')).toEqual(
      found,
    );

    await dao.recordUse(found!.id, '2026-12-11T00:00:00.000Z');
    expect((await dao.findByIssuerSubject(found!.issuer, found!.subjectHash))?.lastUsedAt).toBe(
      '2026-12-11T00:00:00.000Z',
    );

    await dao.deleteByUsername('alice');
    expect(await dao.findByIssuerUsername('https://idp.example.com/issuers/a', 'alice')).toBeNull();
  });

  it('finds users by email ignoring case', async () => {
    const users = mockSource.getRepository(User);
    const suffix = randomUUID().slice(0, 8);
    await users.save(
      users.create({
        username: `mixed-${suffix}`,
        password: 'x',
        email: `Mixed.${suffix}@Example.com`,
      }),
    );
    try {
      const repository = new UserRepository();
      const found = await repository.findAllByEmailInsensitive(`mixed.${suffix}@example.COM`);
      expect(found.map((user) => user.username)).toEqual([`mixed-${suffix}`]);
      expect(await repository.findAllByEmailInsensitive(`other.${suffix}@example.com`)).toEqual([]);
    } finally {
      await users.delete({ username: `mixed-${suffix}` });
    }
  });
});
