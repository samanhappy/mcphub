import {
  AuthResponse,
  LoginCredentials,
  RegisterCredentials,
  ChangePasswordCredentials,
} from '../types';
import { apiPost, apiGet } from '../utils/fetchInterceptor';
import { getToken, setToken, removeToken } from '../utils/interceptors';
import { createBetterAuthClient } from './betterAuthClient';

// Export token management functions
export { getToken, setToken, removeToken };

// Login user
export const login = async (credentials: LoginCredentials): Promise<AuthResponse> => {
  try {
    const response = await apiPost<AuthResponse>('/auth/login', credentials);

    // The auth API returns data directly, not wrapped in a data field
    if (response.success && response.token) {
      setToken(response.token);
      return response;
    }

    if (response.success && response.requiresTwoFactor && response.twoFactorToken) {
      return response;
    }

    return {
      success: false,
      message: response.message || 'Login failed',
      code: response.code,
      lockedUntil: response.lockedUntil,
    };
  } catch (error) {
    console.error('Login error', { error });
    return {
      success: false,
      message: error instanceof Error ? error.message : 'An error occurred during login',
    };
  }
};

// Complete TOTP or recovery-code two-factor login
export const loginWithTotp = async (payload: {
  twoFactorToken: string;
  code?: string;
  recoveryCode?: string;
}): Promise<AuthResponse> => {
  try {
    const response = await apiPost<AuthResponse>('/auth/totp/login', payload);

    if (response.success && response.token) {
      setToken(response.token);
      return response;
    }

    return {
      success: false,
      message: response.message || 'Two-factor verification failed',
      code: response.code,
      lockedUntil: response.lockedUntil,
    };
  } catch (error) {
    console.error('TOTP login error', { error });
    return {
      success: false,
      message: error instanceof Error ? error.message : 'Two-factor verification failed',
    };
  }
};

// Register user
export const register = async (credentials: RegisterCredentials): Promise<AuthResponse> => {
  try {
    const response = await apiPost<AuthResponse>('/auth/register', credentials);

    if (response.success && response.token) {
      setToken(response.token);
      return response;
    }

    return {
      success: false,
      message: response.message || 'Registration failed',
    };
  } catch (error) {
    console.error('Register error', { error });
    return {
      success: false,
      message: error instanceof Error ? error.message : 'An error occurred during registration',
    };
  }
};

// Get current user
export const getCurrentUser = async (): Promise<AuthResponse> => {
  const token = getToken();

  if (!token) {
    return {
      success: false,
      message: 'No authentication token',
    };
  }

  try {
    const response = await apiGet<AuthResponse>('/auth/user');
    return response;
  } catch (error) {
    console.error('Get current user error', { error });
    return {
      success: false,
      message: 'An error occurred while fetching user data',
    };
  }
};

// Get current user via Better Auth session
export const getBetterAuthUser = async (): Promise<AuthResponse> => {
  try {
    const response = await apiGet<AuthResponse>('/better-auth/user');
    return response;
  } catch (error) {
    console.error('Get Better Auth user error', { error });
    return {
      success: false,
      message: 'An error occurred while fetching user data',
    };
  }
};

// Change password
export const changePassword = async (
  credentials: ChangePasswordCredentials,
): Promise<AuthResponse> => {
  const token = getToken();

  if (!token) {
    return {
      success: false,
      message: 'No authentication token',
    };
  }

  try {
    const response = await apiPost<AuthResponse>('/auth/change-password', credentials);
    return response;
  } catch (error) {
    console.error('Change password error', { error });
    return {
      success: false,
      message: 'An error occurred while changing password',
    };
  }
};

export const logout = async (betterAuth?: {
  enabled?: boolean;
  basePath?: string;
}): Promise<void> => {
  // A missing public config cannot rule out an active session cookie.
  if (betterAuth?.enabled !== false) {
    const { data, error } = await createBetterAuthClient(betterAuth?.basePath).signOut();
    if (error || data?.success !== true) {
      throw new Error('Better Auth did not confirm sign-out');
    }
  }
  removeToken();
};
