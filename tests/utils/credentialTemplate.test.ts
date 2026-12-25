import type { ServerConfig } from '../../src/types/index.js';
import {
  argumentCredentialBindings,
  CredentialBindingError,
  hasPersonalAuthentication,
  resolveCredentialArguments,
  resolveCredentialUrl,
  validateCredentialTemplate,
} from '../../src/utils/credentialTemplate.js';

describe('credentialTemplate', () => {
  describe('resolveCredentialArguments', () => {
    it('rejects missing args bindings even when slot names match Object.prototype properties', () => {
      const config: ServerConfig = {
        type: 'stdio',
        command: 'npx',
        args: ['--token={{args.toString}}'],
        credentialTemplate: [{ target: 'args', name: 'toString' }],
      };

      expect(validateCredentialTemplate(config)).toEqual(config.credentialTemplate);
      argumentCredentialBindings.set(config, {});

      expect(() => resolveCredentialArguments(config, config.args!)).toThrow(
        CredentialBindingError,
      );
      expect(() => resolveCredentialArguments(config, config.args!)).toThrow(
        'Missing args credential binding',
      );
    });

    it('resolves own args bindings named after Object.prototype properties when explicitly bound', () => {
      const config: ServerConfig = {
        type: 'stdio',
        command: 'npx',
        args: ['--token={{args.toString}}'],
        credentialTemplate: [{ target: 'args', name: 'toString' }],
      };

      argumentCredentialBindings.set(config, { toString: 'secret-token' });

      expect(resolveCredentialArguments(config, config.args!)).toEqual(['--token=secret-token']);
    });
  });

  describe('resolveCredentialUrl', () => {
    it('ignores inherited properties on the values map', () => {
      const config: ServerConfig = {
        type: 'streamable-http',
        url: 'https://{{url.region}}.example.com/mcp',
        credentialTemplate: [{ target: 'url', name: 'region', allowed: ['us'] }],
      };
      const values = Object.create({ 'url.region': 'us' }) as Record<string, string>;

      expect(() => resolveCredentialUrl(config, values)).toThrow(CredentialBindingError);
    });
  });

  describe('validateCredentialTemplate URL slot authority parsing', () => {
    it.each([
      'https://{{url.region}}.user@example.com/mcp',
      'https://user.{{url.region}}.pass@example.com/mcp',
      'https://a.{{url.region}}@example.com/mcp',
      'https://evil.com\\a.{{url.region}}.b/mcp',
      'https://{{url.region}}.example.com\\path/mcp',
    ])('rejects URL slots smuggled through userinfo or backslashes: %s', (url) => {
      const config: ServerConfig = {
        type: 'streamable-http',
        url,
        credentialTemplate: [{ target: 'url', name: 'region', allowed: ['us'] }],
      };

      expect(() => validateCredentialTemplate(config)).toThrow(CredentialBindingError);
    });
  });

  describe('hasPersonalAuthentication', () => {
    it('returns false when oauth.enabled is false even if identityMode is personal (#1971)', () => {
      expect(
        hasPersonalAuthentication({
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          oauth: { enabled: false, identityMode: 'personal' },
        }),
      ).toBe(false);
    });

    it('returns true for enabled personal OAuth', () => {
      expect(
        hasPersonalAuthentication({
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          oauth: { identityMode: 'personal' },
        }),
      ).toBe(true);
    });
  });
});
