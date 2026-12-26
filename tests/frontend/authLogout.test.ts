import { logout } from '../../frontend/src/services/authService';
import { createBetterAuthClient } from '../../frontend/src/services/betterAuthClient';
import { removeToken } from '../../frontend/src/utils/interceptors';

jest.mock('../../frontend/src/utils/interceptors', () => ({ removeToken: jest.fn() }));
jest.mock('../../frontend/src/services/betterAuthClient', () => ({
  createBetterAuthClient: jest.fn(),
}));

describe('dashboard logout', () => {
  const signOut = jest.fn();
  beforeEach(() => {
    jest.clearAllMocks();
    (createBetterAuthClient as jest.Mock).mockReturnValue({ signOut });
  });

  it('waits for the configured session endpoint before clearing local credentials', async () => {
    let finish!: () => void;
    signOut.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ data: { success: true } });
      }),
    );
    const pending = logout({ enabled: true, basePath: '/api/custom' });
    expect(createBetterAuthClient).toHaveBeenCalledWith('/api/custom');
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(removeToken).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(removeToken).toHaveBeenCalledTimes(1);
  });

  it.each([{ error: { status: 403 } }, { data: '<html>fallback</html>' }])(
    'rejects an unconfirmed sign-out and allows retry',
    async (response) => {
      signOut.mockResolvedValueOnce(response);
      await expect(logout({ enabled: true })).rejects.toThrow();
      expect(removeToken).not.toHaveBeenCalled();
    },
  );

  it('clears local credentials without contacting a disabled provider', async () => {
    await logout({ enabled: false });
    expect(createBetterAuthClient).not.toHaveBeenCalled();
    expect(removeToken).toHaveBeenCalledTimes(1);
  });
});
