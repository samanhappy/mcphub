import { createHash } from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Agent } from 'undici';

import { clearSettingsCache } from '../../src/config/index.js';
import { getSystemConfigDao, JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { SystemConfigDaoImpl } from '../../src/dao/SystemConfigDao.js';
import { scanSkillRepository } from '../../src/services/hostedSkillRepository.js';
import { RequestContextService } from '../../src/services/requestContextService.js';

const writeSettings = (settingsPath: string, settings: unknown): void => {
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
};

describe('SystemConfigDaoImpl smart-routing migration', () => {
  let tmpDir: string;
  let settingsPath: string;
  let originalSettingsEnv: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-system-config-'));
    settingsPath = path.join(tmpDir, 'mcp_settings.json');
    originalSettingsEnv = process.env.MCPHUB_SETTING_PATH;
    process.env.MCPHUB_SETTING_PATH = settingsPath;
  });

  afterEach(() => {
    if (originalSettingsEnv === undefined) {
      delete process.env.MCPHUB_SETTING_PATH;
    } else {
      process.env.MCPHUB_SETTING_PATH = originalSettingsEnv;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not suppress a parallel normal JSON migration on the same DAO', async () => {
    writeSettings(settingsPath, { systemConfig: { smartRouting: { openaiApiKey: 'example' } } });
    const dao = new SystemConfigDaoImpl();
    const context = RequestContextService.getInstance();
    const writes = jest.spyOn(fs, 'writeFileSync');
    try {
      const [preview, normal] = await Promise.all([
        context.runAsReadOnlyPreview(() => dao.get()),
        dao.get(),
      ]);
      expect(preview.smartRouting).toEqual({ llmProviderApiKey: 'example' });
      expect(normal).toEqual(preview);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).systemConfig).toEqual(normal);
    } finally {
      writes.mockRestore();
    }
  });

  it('persists the optional tool-name compatibility flag across fresh DAO instances', async () => {
    writeSettings(settingsPath, { mcpServers: {}, systemConfig: { nameSeparator: '::' } });
    expect((await new SystemConfigDaoImpl().get()).normalizeToolNames).not.toBe(true);
    await new SystemConfigDaoImpl().update({ normalizeToolNames: true });
    expect((await new SystemConfigDaoImpl().get()).normalizeToolNames).toBe(true);
    await new SystemConfigDaoImpl().update({ normalizeToolNames: false });
    expect(await new SystemConfigDaoImpl().get()).toMatchObject({ normalizeToolNames: false, nameSeparator: '::' });
  });

  it('persists dashboard branding across reads and clears it without losing other settings', async () => {
    writeSettings(settingsPath, { mcpServers: {}, systemConfig: { nameSeparator: '::' } });
    await new SystemConfigDaoImpl().update({ dashboardName: 'Team MCP' });
    expect((await new SystemConfigDaoImpl().get()).dashboardName).toBe('Team MCP');
    await new SystemConfigDaoImpl().update({ dashboardName: '' });
    expect(await new SystemConfigDaoImpl().get()).toMatchObject({ dashboardName: '', nameSeparator: '::' });
  });

  it('persists and clears CIDR ranges without losing other settings', async () => {
    writeSettings(settingsPath, { mcpServers: {}, systemConfig: { nameSeparator: '::' } });
    const dao = new SystemConfigDaoImpl();
    await dao.update({ network: { allowedCidrs: ['192.168.1.0/24'] } });
    expect((await dao.get()).network?.allowedCidrs).toEqual(['192.168.1.0/24']);
    await dao.update({ network: { allowedCidrs: [] } });
    expect(await dao.get()).toMatchObject({ nameSeparator: '::', network: { allowedCidrs: [] } });
  });

  it('round-trips scoped Fake-IP exceptions', async () => {
    writeSettings(settingsPath, { mcpServers: {}, systemConfig: {} });
    const fakeIpExceptions = [{ serverId: 'trusted', hostname: 'mcp.example.com' }];
    await new SystemConfigDaoImpl().update({ network: { fakeIpExceptions } });
    expect((await new SystemConfigDaoImpl().get()).network?.fakeIpExceptions).toEqual(fakeIpExceptions);
  });

  it('round-trips policy rules, rejects malformed writes, and fails closed on unreadable configuration', async () => {
    writeSettings(settingsPath, { mcpServers: {}, systemConfig: {} });
    const dao = new SystemConfigDaoImpl();
    const toolPolicies = [{ id: 'read', effect: 'allow' as const, keyId: 'key', tool: 'read' }];
    await dao.update({ toolPolicies });
    expect((await new SystemConfigDaoImpl().get({ failClosed: true })).toolPolicies).toEqual(
      toolPolicies,
    );
    await expect(
      dao.update({ toolPolicies: [{ id: 'bad', effect: 'typo' as 'allow' }] }),
    ).rejects.toThrow('Invalid toolPolicies');
    fs.writeFileSync(settingsPath, '{broken json');
    await expect(new SystemConfigDaoImpl().get({ failClosed: true })).rejects.toThrow();
  });

  it('returns migrated settings when a read-only config rejects writeback', async () => {
    writeSettings(settingsPath, {
      mcpServers: {},
      users: [],
      systemConfig: {
        smartRouting: {
          openaiApiKey: 'legacy-key',
          openaiApiBaseUrl: 'https://legacy.example/v1',
          openaiApiEmbeddingModel: 'legacy-model',
        },
      },
    });
    const writeError = Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
    const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw writeError;
    });

    const config = await new SystemConfigDaoImpl().get();

    expect(config.smartRouting).toEqual({
      llmProviderApiKey: 'legacy-key',
      llmProviderBaseUrl: 'https://legacy.example/v1',
      embeddingModel: 'legacy-model',
    });
    writeSpy.mockRestore();
  });
});

function stubGitHub() {
  const repo = 'test/repo';
  const api = `https://api.github.com/repos/${repo}`;
  const commit = 'a'.repeat(40);
  const treeSha = 'b'.repeat(40);
  const body = '---\nname: kit\ndescription: A guide\n---\n';
  const size = Buffer.byteLength(body);
  const sha = createHash('sha1').update(`blob ${size}\0`).update(body).digest('hex');
  const rawUrl = `https://raw.githubusercontent.com/${repo}/${commit}/kit/SKILL.md`;
  return jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const target = String(input);
    if (target === `${api}/commits/HEAD`) {
      return Response.json({ sha: commit, commit: { tree: { sha: treeSha } } });
    }
    if (target === `${api}/git/trees/${treeSha}?recursive=1`) {
      return Response.json({
        tree: [
          { path: 'kit', type: 'tree', mode: '040000', sha: 'c'.repeat(40), size: 0 },
          { path: 'kit/SKILL.md', type: 'blob', mode: '100644', sha, size },
        ],
        truncated: false,
      });
    }
    if (target === rawUrl) {
      return new Response(body);
    }
    throw new Error(`Unexpected GitHub request: ${target}`);
  });
}

describe('SystemConfigDaoImpl skill repository preview', () => {
  const repoUrl = 'https://github.com/test/repo';
  let tmpDir: string;
  let settingsPath: string;
  let originalEnv: {
    MCPHUB_SETTING_PATH?: string;
    MCPHUB_DATA_DIR?: string;
    USE_DB?: string;
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-system-config-preview-'));
    settingsPath = path.join(tmpDir, 'mcp_settings.json');
    originalEnv = {
      MCPHUB_SETTING_PATH: process.env.MCPHUB_SETTING_PATH,
      MCPHUB_DATA_DIR: process.env.MCPHUB_DATA_DIR,
      USE_DB: process.env.USE_DB,
    };
    process.env.MCPHUB_SETTING_PATH = settingsPath;
    process.env.MCPHUB_DATA_DIR = tmpDir;
    process.env.USE_DB = 'false';
    clearSettingsCache();
    JsonFileDaoFactory.getInstance().resetInstances();
    setDaoFactory(JsonFileDaoFactory.getInstance());
  });

  afterEach(() => {
    jest.restoreAllMocks();
    JsonFileDaoFactory.getInstance().resetInstances();
    clearSettingsCache();
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not rewrite legacy smartRouting settings or poison cache during scanSkillRepository, while normal get persists migration', async () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          mcpServers: {},
          users: [],
          systemConfig: {
            install: { skillImportProxy: 'direct' },
            smartRouting: {
              openaiApiKey: 'legacy-key',
              openaiApiBaseUrl: 'https://legacy.example/v1',
              openaiApiEmbeddingModel: 'legacy-model',
            },
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    const beforeBytes = fs.readFileSync(settingsPath);
    const dao = getSystemConfigDao();
    const fetchSpy = stubGitHub();

    const scan = await scanSkillRepository(repoUrl);

    expect(scan.skills).toEqual([
      expect.objectContaining({ path: 'kit', name: 'kit', conflict: false }),
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchSpy.mock.calls) {
      expect(init).toMatchObject({ dispatcher: expect.any(Agent) });
    }
    expect(fs.readFileSync(settingsPath)).toEqual(beforeBytes);

    const migrated = await dao.get();
    const expectedSmartRouting = {
      llmProviderApiKey: 'legacy-key',
      llmProviderBaseUrl: 'https://legacy.example/v1',
      embeddingModel: 'legacy-model',
    };
    expect(migrated.smartRouting).toEqual(expectedSmartRouting);
    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(persisted.systemConfig.smartRouting).toEqual(expectedSmartRouting);
    expect(persisted.systemConfig.install).toEqual({ skillImportProxy: 'direct' });
  });

  it('keeps proxy lookup fail-closed on missing or corrupted settings without contacting GitHub', async () => {
    const fetchSpy = stubGitHub();
    const missingDir = path.join(tmpDir, 'missing');
    process.env.MCPHUB_SETTING_PATH = path.join(missingDir, 'mcp_settings.json');

    await expect(scanSkillRepository(repoUrl)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(missingDir)).toBe(false);

    process.env.MCPHUB_SETTING_PATH = settingsPath;
    fs.writeFileSync(settingsPath, '{broken json', 'utf8');
    JsonFileDaoFactory.getInstance().resetInstances();
    clearSettingsCache();

    await expect(scanSkillRepository(repoUrl)).rejects.toThrow(SyntaxError);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{broken json');
  });
});
