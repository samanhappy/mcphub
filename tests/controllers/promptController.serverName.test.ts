import { Request, Response } from 'express';

const mockHandleGetPromptRequest = jest.fn();

jest.mock('../../src/services/mcpService.js', () => ({
  handleGetPromptRequest: (...args: unknown[]) => mockHandleGetPromptRequest(...args),
}));

jest.mock('../../src/controllers/dashboardContentContext.js', () => ({
  withDashboardContentContext: (_req: unknown, callback: () => Promise<unknown>) => callback(),
}));

jest.mock('../../src/utils/logger.js', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import { getPrompt } from '../../src/controllers/promptController.js';

describe('promptController - getPrompt server name', () => {
  let mockStatus: jest.Mock;
  let mockResponse: Partial<Response>;

  // Express has already decoded the route param once; this is what the handler receives.
  const makeRequest = (serverName: string) =>
    ({
      params: { serverName, promptName: 'guide' },
      body: { arguments: {} },
    }) as unknown as Request;

  beforeEach(() => {
    jest.clearAllMocks();
    mockStatus = jest.fn().mockReturnThis();
    mockResponse = { json: jest.fn(), status: mockStatus };
    mockHandleGetPromptRequest.mockResolvedValue({ messages: [] });
  });

  it.each(['team%20a', 'save 50%'])('asks server %s as received', async (serverName) => {
    await getPrompt(makeRequest(serverName), mockResponse as Response);

    expect(mockStatus).not.toHaveBeenCalledWith(500);
    expect(mockHandleGetPromptRequest).toHaveBeenCalledWith(
      { params: { name: 'guide', arguments: {} } },
      { server: serverName },
    );
  });
});
