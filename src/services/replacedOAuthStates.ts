import { OAUTH_STATE_TTL_MS } from '../utils/oauthStateTtl.js';

// Display hint only, never used to resolve a server or authorize a callback.
// Keep only recent replacements in this process, without URLs or credentials.
const replacements = new Map<string, number>();

export const rememberReplacedOAuthState = (state: string): void => {
  const now = Date.now();
  for (const [key, replacedAt] of replacements) {
    if (now - replacedAt <= OAUTH_STATE_TTL_MS && replacements.size < 1024) break;
    replacements.delete(key);
  }
  replacements.set(state, now);
};

export const wasOAuthStateReplaced = (state: string): boolean => {
  const replacedAt = replacements.get(state);
  return replacedAt !== undefined && Date.now() - replacedAt <= OAUTH_STATE_TTL_MS;
};

export const resetReplacedOAuthStatesForTests = (): void => replacements.clear();
