import { registerInboundIdentityStrategy } from '../../services/inboundIdentity.js';
import { logger } from '../../utils/logger.js';
import {
  createOpenWebUIInboundStrategy,
  OPEN_WEBUI_STRATEGY_ID,
  resolveOpenWebUIConnectorConfig,
  type OpenWebUIStrategyHandle,
} from './openWebui.js';

interface RegisteredConnector {
  readonly id: string;
  unregister(): void;
  dispose(): void;
}

let activeConnectors: RegisteredConnector[] = [];

/**
 * Registers opt-in Enterprise inbound identity connectors at startup (ADR 0001).
 * Connectors are disabled by default and configured strictly from deployment environment.
 */
export const initializeEeInboundConnectors = (
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): void => {
  shutdownEeInboundConnectors();

  const openWebUiConfig = resolveOpenWebUIConnectorConfig(env);
  if (openWebUiConfig.enabled) {
    const handle: OpenWebUIStrategyHandle = createOpenWebUIInboundStrategy(
      openWebUiConfig,
      fetchImpl,
    );
    const unregister = registerInboundIdentityStrategy(handle.strategy);
    activeConnectors.push({
      id: OPEN_WEBUI_STRATEGY_ID,
      unregister,
      dispose: () => handle.dispose(),
    });
    logger.info('EE inbound identity connector registered', {
      strategyId: OPEN_WEBUI_STRATEGY_ID,
      userJwtEnabled: Boolean(openWebUiConfig.userJwtSecret),
      sessionIntrospectionEnabled: Boolean(openWebUiConfig.baseUrl),
    });
  }
};

/**
 * Unregisters and disposes all active Enterprise inbound identity connectors.
 */
export const shutdownEeInboundConnectors = (): void => {
  for (const connector of activeConnectors) {
    try {
      connector.unregister();
    } finally {
      connector.dispose();
    }
  }
  activeConnectors = [];
};

export {
  createOpenWebUIInboundStrategy,
  OPEN_WEBUI_STRATEGY_ID,
  resolveOpenWebUIConnectorConfig,
  type OpenWebUIConnectorConfig,
  type OpenWebUIStrategyHandle,
} from './openWebui.js';
