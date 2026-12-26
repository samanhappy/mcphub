import { Client } from '@modelcontextprotocol/client';
import type { Agent } from 'undici';
import { createTransportFromConfig } from '../../src/services/mcpService.js';

jest.mock('openid-client', () => ({}));

it.each([true, false])(
  'uses a fresh guarded dispatcher after SDK negotiation closes (token success=%s)',
  async (success) => {
    const issuer = 'https://93.184.216.34';
    const url = issuer + '/mcp';
    const saveTokens = jest.fn();
    const provider = {
      redirectUrl: issuer + '/callback',
      clientMetadata: { redirect_uris: [issuer + '/callback'] },
      clientInformation: () => ({ client_id: 'test' }),
      tokens: () => undefined,
      saveTokens,
      redirectToAuthorization: jest.fn(),
      saveCodeVerifier: jest.fn(),
      codeVerifier: () => 'verifier',
    };
    const agents: Agent[] = [];
    const mockFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const agent = (init as RequestInit & { dispatcher: Agent }).dispatcher;
      agents.push(agent);
      if (agent.destroyed) throw new TypeError('fetch failed');
      if (String(input) === url) return new Response('', { status: 401 });
      if (String(input).includes('oauth-protected-resource')) {
        return Response.json({ resource: url, authorization_servers: [issuer] });
      }
      if (String(input) === issuer + '/token') {
        if (!success) throw new TypeError('token endpoint unavailable');
        return Response.json({ access_token: 'test', token_type: 'Bearer' });
      }
      return Response.json({
        issuer,
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
      });
    });
    try {
      const transport = await createTransportFromConfig(
        'upstream',
        { id: 'upstream', type: 'streamable-http', url },
        undefined,
        provider,
      );
      const client = new Client({ name: 'test', version: '1' });
      await expect(client.connect(transport)).rejects.toThrow('Unauthorized');
      expect(provider.redirectToAuthorization).toHaveBeenCalled();
      expect(agents[0].destroyed).toBe(true);
      if (success) {
        await transport.finishAuth('code');
        expect(saveTokens).toHaveBeenCalledTimes(1);
      } else {
        await expect(transport.finishAuth('code')).rejects.toThrow('token endpoint unavailable');
        expect(saveTokens).not.toHaveBeenCalled();
      }
      expect(agents.at(-1)).not.toBe(agents[0]);
      expect(agents.every((agent) => agent.destroyed)).toBe(true);
    } finally {
      mockFetch.mockRestore();
    }
  },
);
