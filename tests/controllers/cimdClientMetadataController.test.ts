import { Request, Response } from 'express';

const mockGet = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: jest.fn(() => ({ get: mockGet })),
}));

import { getCimdClientMetadata } from '../../src/controllers/cimdClientMetadataController.js';

const makeRes = () =>
  ({
    json: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
  }) as unknown as Response;

const makeReq = (host?: string, protocol = 'https') =>
  ({ protocol, headers: host ? { host } : {} }) as unknown as Request;

describe('CIMD client metadata endpoint', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('publishes a document whose client_id is the configured document URL', async () => {
    mockGet.mockResolvedValue({ install: { baseUrl: 'https://hub.example.com/mcphub' } });
    const res = makeRes();

    await getCimdClientMetadata(makeReq('hub.internal'), res);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      client_id: 'https://hub.example.com/mcphub/oauth/client-metadata.json',
      client_name: 'MCPHub',
      redirect_uris: ['https://hub.example.com/mcphub/oauth/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  it('falls back to the requested origin when no Base URL is configured', async () => {
    mockGet.mockResolvedValue({});
    const res = makeRes();

    await getCimdClientMetadata(makeReq('hub.example.com'), res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        client_id: 'https://hub.example.com/oauth/client-metadata.json',
        redirect_uris: ['https://hub.example.com/oauth/callback'],
      }),
    );
  });

  it('reports a server error when the system configuration cannot be read', async () => {
    mockGet.mockRejectedValue(new Error('unavailable'));
    const res = makeRes();

    await getCimdClientMetadata(makeReq('hub.example.com'), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'server_error' });
  });
});
