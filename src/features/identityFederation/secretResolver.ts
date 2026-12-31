import { FederationValidationError } from './types.js';

/**
 * Strict secret-reference pattern.
 *
 * Only environment variables under the explicit `MCPHUB_EE_FED_` prefix are
 * permitted so an administrator or misconfigured policy cannot exfiltrate or
 * bind unrelated runtime secrets (e.g. `DB_URL`, `JWT_SECRET`).
 */
export const SECRET_REF_PREFIX = 'env:';
export const SECRET_ENV_VAR_PREFIX = 'MCPHUB_FED_';
export const LEGACY_SECRET_ENV_VAR_PREFIX = 'MCPHUB_EE_FED_';
const SECRET_REF_PATTERN = /^env:MCPHUB_(?:EE_)?FED_[A-Z0-9_]{1,96}$/;

export interface SecretRefStatus {
  valid: boolean;
  resolved: boolean;
  envVarName?: string;
}

export const isValidSecretRef = (ref: string): boolean =>
  typeof ref === 'string' && SECRET_REF_PATTERN.test(ref);

export const assertValidSecretRef = (ref: string): string => {
  if (!isValidSecretRef(ref)) {
    throw new FederationValidationError(
      `clientSecretRef must reference an environment variable matching "${SECRET_REF_PREFIX}${SECRET_ENV_VAR_PREFIX}<NAME>" (raw secrets are not permitted)`,
    );
  }
  return ref;
};

export const extractSecretEnvVarName = (ref: string): string | undefined => {
  if (!isValidSecretRef(ref)) {
    return undefined;
  }
  return ref.slice(SECRET_REF_PREFIX.length);
};

/**
 * Resolves a validated `env:MCPHUB_EE_FED_*` secret reference from the process
 * environment. Returns `undefined` when invalid, unset, or whitespace-only.
 * Never logs the resolved secret value.
 */
export const resolveSecretRef = (
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined => {
  const varName = extractSecretEnvVarName(ref);
  if (!varName) {
    return undefined;
  }
  const value = env[varName];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** Non-sensitive status inspection safe for Admin API responses and diagnostics. */
export const inspectSecretRef = (
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): SecretRefStatus => {
  const envVarName = extractSecretEnvVarName(ref);
  if (!envVarName) {
    return { valid: false, resolved: false };
  }
  return {
    valid: true,
    resolved: resolveSecretRef(ref, env) !== undefined,
    envVarName,
  };
};
