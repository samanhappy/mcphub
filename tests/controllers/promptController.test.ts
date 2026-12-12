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

describe('promptController - getPrompt', () => {
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;
  let mockResponse: Partial<Response>;

  // Express has already decoded the route param once; this is what the handler receives.
  const makeRequest = (promptName: string) =>
    ({
      params: { serverName: 'test-server', promptName },
      body: { arguments: {} },
    }) as unknown as Request;

  beforeEach(() => {
    jest.clearAllMocks();
    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnThis();
    mockResponse = { json: mockJson, status: mockStatus };
    mockHandleGetPromptRequest.mockResolvedValue({ messages: [] });
  });

  it.each(['Save 50% now', 'report%20weekly'])(
    'asks for the prompt named %s as received',
    async (promptName) => {
      await getPrompt(makeRequest(promptName), mockResponse as Response);

      expect(mockStatus).not.toHaveBeenCalledWith(500);
      expect(mockHandleGetPromptRequest).toHaveBeenCalledWith(
        { params: { name: promptName, arguments: {} } },
        { server: 'test-server' },
      );
    },
  );
});
