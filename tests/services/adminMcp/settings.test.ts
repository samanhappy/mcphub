import { ADMIN_MCP_ENV, resolveAdminMcpSettings } from '../../../src/services/adminMcp/settings.js';

describe('resolveAdminMcpSettings', () => {
  const original = { env: process.env[ADMIN_MCP_ENV], hubMode: process.env.HUB_MODE };

  afterEach(() => {
    if (original.env === undefined) delete process.env[ADMIN_MCP_ENV];
    else process.env[ADMIN_MCP_ENV] = original.env;
    if (original.hubMode === undefined) delete process.env.HUB_MODE;
    else process.env.HUB_MODE = original.hubMode;
  });

  beforeEach(() => {
    delete process.env[ADMIN_MCP_ENV];
    delete process.env.HUB_MODE;
  });

  it('is off and read-only by default', () => {
    expect(resolveAdminMcpSettings(undefined)).toEqual({
      enabled: false,
      readOnly: true,
      envOverridden: false,
      hosted: false,
    });
    expect(resolveAdminMcpSettings({ adminMcp: {} })).toMatchObject({
      enabled: false,
      readOnly: true,
    });
  });

  it('follows the stored settings', () => {
    expect(resolveAdminMcpSettings({ adminMcp: { enabled: true, readOnly: false } })).toEqual({
      enabled: true,
      readOnly: false,
      envOverridden: false,
      hosted: false,
    });
  });

  it.each([
    ['1', true],
    ['true', true],
    ['ON', true],
    ['0', false],
    ['no', false],
  ])('lets %s in the environment decide enabled', (value, expected) => {
    process.env[ADMIN_MCP_ENV] = value;
    const resolved = resolveAdminMcpSettings({ adminMcp: { enabled: !expected } });
    expect(resolved.enabled).toBe(expected);
    expect(resolved.envOverridden).toBe(true);
  });

  it('ignores an unrecognised environment value', () => {
    process.env[ADMIN_MCP_ENV] = 'maybe';
    expect(resolveAdminMcpSettings({ adminMcp: { enabled: true } })).toMatchObject({
      enabled: true,
      envOverridden: false,
    });
  });

  it('never enables the endpoint in hosted mode', () => {
    process.env.HUB_MODE = 'hosted';
    process.env[ADMIN_MCP_ENV] = 'true';
    expect(resolveAdminMcpSettings({ adminMcp: { enabled: true } })).toMatchObject({
      enabled: false,
      hosted: true,
    });
  });
});
