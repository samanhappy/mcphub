import {
  buildCimdClientMetadataDocument,
  buildCimdClientMetadataUrl,
  cimdRedirectUri,
  resolveCimdClientId,
} from '../../src/utils/cimdClientMetadata.js';

describe('CIMD client metadata document', () => {
  it.each([
    ['https://hub.example.com', 'https://hub.example.com/oauth/client-metadata.json'],
    ['https://hub.example.com/', 'https://hub.example.com/oauth/client-metadata.json'],
    ['  https://hub.example.com  ', 'https://hub.example.com/oauth/client-metadata.json'],
    ['https://hub.example.com/mcphub', 'https://hub.example.com/mcphub/oauth/client-metadata.json'],
  ])('derives the document URL from base URL %s', (baseUrl, expected) => {
    expect(buildCimdClientMetadataUrl(baseUrl)).toBe(expected);
  });

  it.each([undefined, '', '   ', 'not a url'])('has no document URL for base URL %s', (baseUrl) => {
    expect(buildCimdClientMetadataUrl(baseUrl)).toBeUndefined();
    expect(buildCimdClientMetadataDocument(baseUrl)).toBeUndefined();
  });

  it('offers a client_id only over HTTPS, because the authorization server fetches it', () => {
    expect(resolveCimdClientId('https://hub.example.com')).toBe(
      'https://hub.example.com/oauth/client-metadata.json',
    );
    expect(resolveCimdClientId('http://localhost:3000')).toBeUndefined();
    expect(resolveCimdClientId(undefined)).toBeUndefined();
  });

  it('describes a public client whose client_id is the document URL', () => {
    const baseUrl = 'https://hub.example.com/mcphub';
    const document = buildCimdClientMetadataDocument(baseUrl);

    expect(document).toEqual({
      client_id: 'https://hub.example.com/mcphub/oauth/client-metadata.json',
      client_name: 'MCPHub',
      redirect_uris: ['https://hub.example.com/mcphub/oauth/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    expect(document?.client_id).toBe(buildCimdClientMetadataUrl(baseUrl));
    expect(document?.redirect_uris).toEqual([cimdRedirectUri(baseUrl)]);
  });
});
