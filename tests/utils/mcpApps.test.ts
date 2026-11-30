import {
  hasMcpAppsCapability,
  MCP_APPS_CAPABILITIES,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
} from '../../src/utils/mcpApps.js';

describe('mcpApps utilities', () => {
  it('advertises MCP Apps under both extensions and experimental', () => {
    const expectedExtension = {
      mimeTypes: [MCP_APPS_MIME_TYPE],
    };

    expect(MCP_APPS_CAPABILITIES).toEqual({
      extensions: {
        [MCP_APPS_EXTENSION_ID]: expectedExtension,
      },
      experimental: {
        [MCP_APPS_EXTENSION_ID]: expectedExtension,
      },
    });
  });

  it('recognizes MCP Apps capabilities across extensions and experimental', () => {
    expect(hasMcpAppsCapability(MCP_APPS_CAPABILITIES)).toBe(true);
    expect(
      hasMcpAppsCapability({
        extensions: {
          [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
        },
      }),
    ).toBe(true);
    expect(
      hasMcpAppsCapability({
        experimental: {
          [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
        },
      }),
    ).toBe(true);
    expect(
      hasMcpAppsCapability({
        experimental: {
          [MCP_APPS_EXTENSION_ID]: {},
        },
        extensions: {
          [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
        },
      }),
    ).toBe(true);
  });

  it('rejects missing or incompatible MCP Apps capabilities', () => {
    expect(hasMcpAppsCapability(undefined)).toBe(false);
    expect(hasMcpAppsCapability({})).toBe(false);
    expect(
      hasMcpAppsCapability({
        extensions: {
          [MCP_APPS_EXTENSION_ID]: { mimeTypes: ['text/plain'] },
        },
      }),
    ).toBe(false);
  });
});
