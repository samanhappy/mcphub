import { apiGet, apiPost } from '../utils/fetchInterceptor';

export interface TotpStatus {
  enabled: boolean;
  available: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
  recoveryCodesRemaining: number;
}

export interface TotpSetupResponse {
  success: boolean;
  secret?: string;
  otpauthUri?: string;
  setupToken?: string;
  code?: string;
  message?: string;
}

export interface TotpCodesResponse {
  success: boolean;
  recoveryCodes?: string[];
  code?: string;
  lockedUntil?: string;
  message?: string;
}

export interface TotpActionResponse {
  success: boolean;
  code?: string;
  lockedUntil?: string;
  message?: string;
}

export const getTotpStatus = (): Promise<{
  success: boolean;
  data?: TotpStatus;
  message?: string;
}> => apiGet('/auth/totp/status');

export const setupTotp = (currentPassword: string): Promise<TotpSetupResponse> =>
  apiPost('/auth/totp/setup', { currentPassword });

export const enableTotp = (setupToken: string, code: string): Promise<TotpCodesResponse> =>
  apiPost('/auth/totp/enable', { setupToken, code });

export const disableTotp = (params: {
  currentPassword: string;
  code?: string;
  recoveryCode?: string;
}): Promise<TotpActionResponse> => apiPost('/auth/totp/disable', params);

export const regenerateRecoveryCodes = (
  currentPassword: string,
  code: string,
): Promise<TotpCodesResponse> =>
  apiPost('/auth/totp/recovery-codes/regenerate', { currentPassword, code });
