// Manual #1881 compatibility probe: pnpm backend:build && node scripts/verify-plugin-marketplace.mjs
// Only generated fixtures are extracted. No real group, credentials or MCP calls.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';

const root = mkdtempSync(join(tmpdir(), 'mcphub-plugins-'));
const claudeMarket = join(root, 'claude-market');
const codexMarket = join(root, 'codex-market');
const name = 'mcphub-demo';
const catalog = 'hub-test';
const plugin = name + '@' + catalog;
const endpoint = 'https://example.invalid/mcp/demo';
const skill = 'skills/greeting/SKILL.md';
const json = (value) => JSON.stringify(value, null, 2) + '\n';

function run(client, ...args) {
  return execFileSync(client, args, {
    cwd: root,
    stdio: 'pipe',
    env: {
      PATH: process.env.PATH,
      HOME: root,
      CLAUDE_CONFIG_DIR: join(root, 'claude'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CODEX_HOME: join(root, 'codex'),
    },
    timeout: 30000,
    encoding: 'utf8',
  }).trim();
}

function pack(files) {
  const archive = new AdmZip();
  for (const path of Object.keys(files).sort()) {
    const entry = archive.addFile(path, Buffer.from(files[path]), '', 0o100644);
    entry.header.time = new Date(2000, 0, 1);
  }
  return archive.toBuffer();
}

function publish(client, version) {
  const claude = client === 'claude';
  const market = claude ? claudeMarket : codexMarket;
  const schema = 'https://agent-plugins.org/schemas/1.0.0/';
  const metadata = { name, version, description: 'Demo group' };
  const files = {
    [skill]: '---\nname: greeting\ndescription: Say hello\n---\nHello ' + version + '\n',
    [claude ? '.claude-plugin/plugin.json' : 'plugin.json']: json({
      ...metadata,
      $schema: claude ? undefined : schema + 'plugin.schema.json',
    }),
    [claude ? '.mcp.json' : 'mcp.json']: json({
      $schema: claude ? undefined : schema + 'mcp.schema.json',
      mcpServers: { [name]: { type: claude ? 'http' : 'streamable-http', url: endpoint } },
    }),
  };
  const zip = pack(files);
  assert.deepEqual(zip, pack(files));
  console.log(client, version, createHash('sha256').update(zip).digest('hex'));
  const path = './plugins/' + name;
  const folder = join(market, path);
  rmSync(folder, { recursive: true, force: true });
  new AdmZip(zip).extractAllTo(folder);
  const directory = join(market, claude ? '.claude-plugin' : '.agents/plugins');
  mkdirSync(directory, { recursive: true });
  const item = claude
    ? { ...metadata, source: path }
    : {
        name,
        source: { source: 'local', path },
        category: 'Productivity',
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      };
  writeFileSync(
    join(directory, 'marketplace.json'),
    json({
      name: catalog,
      owner: claude ? { name: 'Fixture' } : undefined,
      plugins: [item],
    }),
  );
  return (installed) => {
    for (const [file, content] of Object.entries(files)) {
      assert.equal(readFileSync(join(installed, file), 'utf8'), content);
    }
  };
}

try {
  mkdirSync(join(root, 'codex'));
  console.log(run('claude', '--version'));
  for (const version of ['1.0.0', '1.1.0']) {
    const verify = publish('claude', version);
    if (version === '1.0.0') {
      run('claude', 'plugin', 'marketplace', 'add', claudeMarket);
      run('claude', 'plugin', 'install', plugin);
    } else {
      run('claude', 'plugin', 'marketplace', 'update', catalog);
      run('claude', 'plugin', 'update', plugin);
      // A malformed follow-up catalog must leave the installed copy intact.
      writeFileSync(join(claudeMarket, '.claude-plugin/marketplace.json'), '{}');
      assert.throws(
        () => run('claude', 'plugin', 'marketplace', 'update', catalog),
        (error) => error.status === 1 && /invalid schema/i.test(error.stderr + error.stdout),
      );
    }
    const registry = JSON.parse(
      readFileSync(join(root, 'claude/plugins/installed_plugins.json'), 'utf8'),
    );
    const [active] = registry.plugins[plugin];
    assert.equal(active.version, version);
    verify(active.installPath);
  }

  console.log(run('codex', '--version'));
  const verify = publish('codex', '1.0.0');
  run('codex', 'plugin', 'marketplace', 'add', codexMarket);
  run('codex', 'plugin', 'add', plugin);
  verify(join(root, 'codex/plugins/cache', catalog, name, '1.0.0'));
  const servers = JSON.parse(run('codex', 'mcp', 'list', '--json'));
  assert.ok(servers.some((server) => server.transport.url === endpoint));
  console.log('Verified Claude Code local install/update and Codex local install/MCP discovery.');

  // Verify both clients select their own index in the same exported repository.
  const { buildGitMarketplace } = await import('../dist/services/plugins/distributions/git.js');
  const { buildPluginArchive } = await import('../dist/services/plugins/archive.js');
  const groupId = '11111111-1111-4111-8111-111111111111';
  const { marketplacePluginName } = await import('../dist/utils/marketplaceBase.js');
  const groupName = marketplacePluginName({ name: 'Dev Tools' });
  const repo = join(root, 'repo');
  const snapshot = {
    groupId,
    name: groupName,
    description: 'Demo group',
    mcpEndpoint: endpoint + '/git',
    skills: new Map([[skill, Buffer.from('---\nname: greeting\ndescription: Hello\n---\nHello')]]),
  };
  const files = buildGitMarketplace(snapshot, 'Authorization');
  const source = join(root, 'source');
  new AdmZip(buildPluginArchive(files).zip).extractAllTo(source);
  run('git', 'init', source);
  run('git', '-C', source, 'add', '.');
  run(
    'git',
    '-C',
    source,
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'user.name=Fixture',
    'commit',
    '-m',
    'Export',
  );
  run('git', 'clone', source, repo);
  const target = groupName + '@mcphub-' + groupName;
  for (const client of ['claude', 'codex']) {
    run(client, 'plugin', 'marketplace', 'add', repo);
    run(client, 'plugin', client === 'claude' ? 'install' : 'add', target);
  }
  const installed = JSON.parse(
    readFileSync(join(root, 'claude/plugins/installed_plugins.json'), 'utf8'),
  );
  const claudePath = installed.plugins[target][0].installPath;
  assert.match(readFileSync(join(claudePath, '.mcp.json'), 'utf8'), /MCPHUB_TOKEN/);
  assert.deepEqual(readFileSync(join(claudePath, skill)), snapshot.skills.get(skill));
  const gitServers = JSON.parse(run('codex', 'mcp', 'list', '--json'));
  assert.ok(
    gitServers.some(
      (s) =>
        s.transport.url === snapshot.mcpEndpoint &&
        s.transport.bearer_token_env_var === 'MCPHUB_TOKEN',
    ),
  );
  console.log('Verified both clients install from a shared Git marketplace export.');
} finally {
  rmSync(root, { recursive: true, force: true });
}
