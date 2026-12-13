import type { ServerInfo } from '../types/index.js';
import { logger } from '../utils/logger.js';

type ToolEmbeddingSyncState = {
  token: number;
  failed: boolean;
};

// Keyed by ServerInfo instance so personal-auth runtimes stay isolated.
const serverToolEmbeddingSyncStates = new WeakMap<ServerInfo, ToolEmbeddingSyncState>();

export const needsToolEmbeddingSyncRetry = (serverInfo: ServerInfo): boolean =>
  serverToolEmbeddingSyncStates.get(serverInfo)?.failed === true;

export const trackToolEmbeddingSync = (
  serverInfo: ServerInfo,
  syncPromise: Promise<unknown>,
  onErrorMessage: string,
): void => {
  const state = serverToolEmbeddingSyncStates.get(serverInfo) ?? { token: 0, failed: false };
  const token = state.token + 1;
  state.token = token;
  state.failed = false;
  serverToolEmbeddingSyncStates.set(serverInfo, state);
  void syncPromise.catch(() => {
    if (state.token === token) {
      state.failed = true;
    }
    logger.warn(onErrorMessage);
  });
};
