const mockApiPost = jest.fn();

jest.mock('../../frontend/src/utils/fetchInterceptor', () => ({
  apiPost: mockApiPost,
}));

import {
  authorizeServerOAuth,
  disconnectServerOAuth,
} from '../../frontend/src/services/serverOAuthService';

describe('disconnectServerOAuth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApiPost.mockResolvedValue({ success: true });
  });

  it('posts to the encoded upstream OAuth disconnect endpoint with token scope by default', async () => {
    await disconnectServerOAuth('notion/workspace');

    expect(mockApiPost).toHaveBeenCalledWith(
      '/servers/notion%2Fworkspace/oauth/disconnect',
      { scope: 'tokens' },
    );
  });
});

describe('authorizeServerOAuth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApiPost.mockResolvedValue({ success: true });
  });

  it('posts to the encoded shared OAuth authorize endpoint', async () => {
    await authorizeServerOAuth('notion/workspace');

    expect(mockApiPost).toHaveBeenCalledWith('/servers/notion%2Fworkspace/oauth/authorize', {});
  });
});
