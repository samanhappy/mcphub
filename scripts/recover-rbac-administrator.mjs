#!/usr/bin/env node
// Offline operator recovery for Enterprise RBAC.
//
// The management API correctly refuses to demote, disable or delete the last
// enabled Administrator. When every Administrator account has been lost anyway
// (for example a direct SQL mistake), the API cannot be used to recover, so this
// script is the only supported path. It is deliberately offline: it needs a
// direct database connection and has no HTTP surface.
//
// Startup activates the model and refuses to boot when preflight fails, so a
// deployment with no enabled Administrator cannot even reach the API. This
// script therefore also runs against a not-yet-activated state row: the
// assignment it writes is what makes the next startup preflight pass.
//
// Usage:
//   node scripts/recover-rbac-administrator.mjs --user-id <uuid> [--dry-run]
//   node scripts/recover-rbac-administrator.mjs --user-id <uuid> --enable --yes
//
// Environment:
//   DB_URL  PostgreSQL connection string (overridable with --database-url)

import { Client } from 'pg';

const ADMINISTRATOR_ROLE_ID = '00000000-0000-4000-9000-000000000001';
const ADMINISTRATOR_ROLE_SLUG = 'administrator';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const parseArgs = (argv) => {
  const options = { dryRun: false, enable: false, yes: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--user-id') {
      options.userId = argv[++index];
    } else if (arg === '--database-url') {
      options.databaseUrl = argv[++index];
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--enable') {
      options.enable = true;
    } else if (arg === '--yes') {
      options.yes = true;
    } else {
      throw new Error(`Unknown argument '${arg}'`);
    }
  }
  return options;
};

const usage = () => {
  console.error(
    [
      'Usage: node scripts/recover-rbac-administrator.mjs --user-id <uuid> [options]',
      '',
      'Options:',
      '  --user-id <uuid>      Stable user UUID to restore as Administrator (required)',
      '  --database-url <url>  PostgreSQL connection string (default: $DB_URL)',
      '  --enable               Also clear users.disabled when the account is disabled',
      '  --dry-run              Report the plan without writing',
      '  --yes                  Confirm the write; required unless --dry-run',
    ].join('\n'),
  );
};

const main = async () => {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    usage();
    throw error;
  }

  if (!options.userId) {
    usage();
    throw new Error('--user-id is required');
  }
  if (!UUID_PATTERN.test(options.userId)) {
    throw new Error('--user-id must be a canonical UUID');
  }
  const databaseUrl = options.databaseUrl ?? process.env.DB_URL;
  if (!databaseUrl) {
    throw new Error('No database connection string: pass --database-url or set DB_URL');
  }
  if (!options.dryRun && !options.yes) {
    throw new Error('Refusing to write without --yes (use --dry-run to preview)');
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM ee_rbac_state WHERE id = 1 FOR UPDATE');

    const stateRows = await client.query(
      'SELECT schema_version, activated, policy_revision FROM ee_rbac_state WHERE id = 1',
    );
    const state = stateRows.rows[0];
    if (!state) {
      throw new Error(
        'ee_rbac_state has no version marker row; apply docs/ee/migrations/0001-rbac.sql first',
      );
    }
    if (!state.activated) {
      // Startup activates the model and refuses to boot when preflight fails, so
      // a deployment with no enabled Administrator is locked out of the service
      // entirely and cannot reach the management API. Pre-assigning the
      // Administrator role here is the remedy: the next start sees an enabled
      // Administrator, passes preflight and activates, initializing the
      // remaining users around this assignment.
      console.log(
        'Note: the model is not activated yet. The assignment written here makes the next startup preflight pass.',
      );
    }

    const roleRows = await client.query(
      'SELECT id, slug FROM ee_rbac_roles WHERE id = $1 AND slug = $2',
      [ADMINISTRATOR_ROLE_ID, ADMINISTRATOR_ROLE_SLUG],
    );
    if (roleRows.rows.length === 0) {
      throw new Error(
        'The protected built-in Administrator role is missing; restart the service to reseed it',
      );
    }

    const userRows = await client.query(
      'SELECT id, username, disabled, "isAdmin" AS is_admin FROM users WHERE id = $1',
      [options.userId],
    );
    const user = userRows.rows[0];
    if (!user) {
      throw new Error(`No user exists with id ${options.userId}`);
    }
    if (user.disabled && !options.enable) {
      throw new Error(
        `User '${user.username}' is disabled; re-run with --enable to re-enable the account as part of the recovery`,
      );
    }

    const assignmentRows = await client.query(
      'SELECT role_id FROM ee_rbac_user_roles WHERE user_id = $1',
      [options.userId],
    );
    const currentRoleId = assignmentRows.rows[0]?.role_id ?? null;

    console.log('Enterprise RBAC administrator recovery');
    console.log(`  database state   : schema ${state.schema_version}, revision ${state.policy_revision}`);
    console.log(`  target user      : ${user.username} (${user.id})`);
    console.log(`  account disabled : ${user.disabled ? 'yes' : 'no'}`);
    console.log(`  stored isAdmin   : ${user.is_admin ? 'true' : 'false'}`);
    console.log(
      `  current role     : ${currentRoleId === ADMINISTRATOR_ROLE_ID ? ADMINISTRATOR_ROLE_SLUG : (currentRoleId ?? 'none')}`,
    );

    if (currentRoleId === ADMINISTRATOR_ROLE_ID && !user.disabled && user.is_admin) {
      await client.query('ROLLBACK');
      console.log('Nothing to do: the user already holds the enabled Administrator role.');
      return;
    }

    if (options.dryRun) {
      await client.query('ROLLBACK');
      console.log('Dry run: no changes were written.');
      return;
    }

    await client.query(
      `INSERT INTO ee_rbac_user_roles (user_id, role_id, assigned_by, assigned_at, updated_at)
       VALUES ($1, $2, NULL, now(), now())
       ON CONFLICT (user_id) DO UPDATE SET
         role_id = EXCLUDED.role_id,
         assigned_by = NULL,
         updated_at = now()`,
      [options.userId, ADMINISTRATOR_ROLE_ID],
    );
    await client.query('UPDATE users SET "isAdmin" = true, disabled = false WHERE id = $1', [
      options.userId,
    ]);
    const revisionRows = await client.query(
      `UPDATE ee_rbac_state
       SET policy_revision = (COALESCE(NULLIF(policy_revision, '')::bigint, 0) + 1)::text,
           updated_at = now()
       WHERE id = 1
       RETURNING policy_revision`,
    );
    await client.query(
      `INSERT INTO audit_events (actor_username, actor_via, action, target_type, target_id, outcome, changed_fields, detail)
       VALUES ($1, 'offline-script', 'ee.rbac.administrator.recover', 'user', $2, 'success', $3, $4)`,
      [
        process.env.USER ?? 'offline-operator',
        options.userId,
        JSON.stringify(['roleId', 'isAdmin']),
        JSON.stringify({
          roleId: ADMINISTRATOR_ROLE_ID,
          roleSlug: ADMINISTRATOR_ROLE_SLUG,
          reenabled: Boolean(user.disabled && options.enable),
        }),
      ],
    );

    await client.query('COMMIT');
    console.log(
      `Recovered: '${user.username}' now holds the protected Administrator role (policy revision ${revisionRows.rows[0]?.policy_revision}).`,
    );
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
};

main().catch((error) => {
  console.error(`Recovery failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
