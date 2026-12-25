import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ServerFormData } from '../../frontend/src/types/index.js';
import { AuthSection } from '../../frontend/src/components/server-form/AuthSection';
import { GraphQLAuthFields } from '../../frontend/src/components/server-form/GraphQLAuthFields';
import { KeyValueListEditor } from '../../frontend/src/components/server-form/FormPrimitives';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../../frontend/src/components/ui/ToggleGroup', () => ({
  Switch: () => null,
}));
jest.mock('../../frontend/src/components/ui/Select', () => ({
  Select: () => null,
}));

const baseFormData = (overrides: Partial<ServerFormData> = {}): ServerFormData => ({
  name: 'calendarmcp',
  url: 'https://example.com/mcp',
  command: '',
  arguments: '',
  args: [],
  type: 'streamable-http',
  env: [],
  headers: [],
  ...overrides,
});

const getInputTag = (html: string, id: string): string => {
  const match = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
  expect(match).not.toBeNull();
  return match![0];
};

describe('non-login secret form autofill attributes', () => {
  test('SSE / Streamable HTTP OAuth fields prevent browser password autofill', () => {
    const html = renderToStaticMarkup(
      createElement(AuthSection, {
        formData: baseFormData({ oauth: { clientId: '', clientSecret: '' } }),
        setFormData: jest.fn(),
        serverType: 'streamable-http',
        isAdmin: true,
        openApiSourcePresent: false,
        openApiStatsLoading: false,
        securityDetectionLoading: false,
        openApiSecurityNotice: null,
        onDetectOpenApiSecurity: jest.fn(),
        onMarkOpenApiSecurityTouched: jest.fn(),
        onOAuthChange: jest.fn(),
        relayOrigins: '',
        setRelayOrigins: jest.fn(),
        relayMetadata: '',
        setRelayMetadata: jest.fn(),
        onFieldMutated: jest.fn(),
      }),
    );

    expect(getInputTag(html, 'oauth-clientId')).toContain('autoComplete="off"');
    expect(getInputTag(html, 'oauth-clientSecret')).toContain('autoComplete="new-password"');
    expect(getInputTag(html, 'oauth-clientSecret')).not.toContain('autoComplete="off"');
    expect(getInputTag(html, 'server-passthroughHeaders')).toContain('autoComplete="off"');
  });

  test('OpenAPI OAuth2 and API key fields prevent browser password autofill', () => {
    const oauth2Html = renderToStaticMarkup(
      createElement(AuthSection, {
        formData: baseFormData({
          type: 'openapi',
          openapi: {
            url: 'https://example.com/openapi.json',
            securityType: 'oauth2',
            specSecurityType: 'apiKey',
          },
        }),
        setFormData: jest.fn(),
        serverType: 'openapi',
        isAdmin: true,
        openApiSourcePresent: true,
        openApiStatsLoading: false,
        securityDetectionLoading: false,
        openApiSecurityNotice: null,
        onDetectOpenApiSecurity: jest.fn(),
        onMarkOpenApiSecurityTouched: jest.fn(),
        onOAuthChange: jest.fn(),
        relayOrigins: '',
        setRelayOrigins: jest.fn(),
        relayMetadata: '',
        setRelayMetadata: jest.fn(),
        onFieldMutated: jest.fn(),
      }),
    );

    expect(getInputTag(oauth2Html, 'openapi-oauth2TokenUrl')).toContain('autoComplete="off"');
    expect(getInputTag(oauth2Html, 'openapi-oauth2ClientId')).toContain('autoComplete="off"');
    expect(getInputTag(oauth2Html, 'openapi-oauth2ClientSecret')).toContain(
      'autoComplete="new-password"',
    );
    expect(getInputTag(oauth2Html, 'openapi-oauth2Token')).toContain('autoComplete="new-password"');
    expect(getInputTag(oauth2Html, 'openapi-specApiKeyName')).toContain('autoComplete="off"');
    expect(getInputTag(oauth2Html, 'openapi-specApiKeyValue')).toContain(
      'autoComplete="new-password"',
    );
    expect(getInputTag(oauth2Html, 'openapi-passthroughHeaders')).toContain('autoComplete="off"');
  });

  test('GraphQL OAuth2 fields prevent browser password autofill', () => {
    const html = renderToStaticMarkup(
      createElement(GraphQLAuthFields, {
        formData: baseFormData({
          type: 'graphql',
          graphql: { securityType: 'oauth2' },
        }),
        setFormData: jest.fn(),
        onFieldMutated: jest.fn(),
      }),
    );

    expect(getInputTag(html, 'graphql-oauth2TokenUrl')).toContain('autoComplete="off"');
    expect(getInputTag(html, 'graphql-oauth2ClientId')).toContain('autoComplete="off"');
    expect(getInputTag(html, 'graphql-oauth2ClientSecret')).toContain(
      'autoComplete="new-password"',
    );
    expect(getInputTag(html, 'graphql-oauth2Token')).toContain('autoComplete="new-password"');
    expect(getInputTag(html, 'graphql-passthroughHeaders')).toContain('autoComplete="off"');
  });

  test('KeyValueListEditor sets autoComplete="off" on key and "new-password" on hidden value', () => {
    const html = renderToStaticMarkup(
      createElement(KeyValueListEditor, {
        label: 'Headers',
        addLabel: 'Add',
        items: [{ key: 'X-Api-Key', value: '', visible: false }],
        onAdd: jest.fn(),
        onChange: jest.fn(),
        onRemove: jest.fn(),
        keyPlaceholder: 'Key',
        valuePlaceholder: 'Value',
        visibilityLabel: 'Show',
        savedValuePlaceholder: 'Saved',
        visibleAfterSavePlaceholder: 'Visible',
        getRemoveAriaLabel: (index: number) => `Remove ${index}`,
      }),
    );

    const inputs = html.match(/<input[^>]*>/g) ?? [];
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toContain('type="text"');
    expect(inputs[0]).toContain('autoComplete="off"');
    expect(inputs[1]).toContain('type="password"');
    expect(inputs[1]).toContain('autoComplete="new-password"');
  });

  test('no PasswordInput or type="password" input in frontend/src uses autoComplete="off"', () => {
    const frontendSrcDir = path.resolve(process.cwd(), 'frontend/src');
    const tsxFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(fullPath);
        else if (entry.isFile() && entry.name.endsWith('.tsx')) tsxFiles.push(fullPath);
      }
    };
    walk(frontendSrcDir);

    const violations: string[] = [];
    const passwordTagPattern = /<(?:PasswordInput|input)\b[^>]*>/g;
    for (const file of tsxFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const match of content.matchAll(passwordTagPattern)) {
        const tag = match[0];
        const isPasswordField =
          tag.startsWith('<PasswordInput') || /type=(?:"password"|'password')/.test(tag);
        if (isPasswordField && /autoComplete=(?:"off"|'off')/.test(tag)) {
          violations.push(`${path.relative(process.cwd(), file)}: ${tag.replace(/\s+/g, ' ')}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
