import { ServerInfo } from '../types/index.js';

/**
 * Whether a server can serve a tool request right now: enabled, and either
 * connected or configured to start on demand. A disconnected on-demand server
 * may still have a cached tool list from a previous wake-up, and the call path
 * wakes it; any other disconnected server cannot serve the request (#1029).
 */
export const canServeToolRequests = (serverInfo: ServerInfo): boolean =>
  serverInfo.enabled !== false &&
  (serverInfo.status === 'connected' || serverInfo.config?.startOnDemand === true);

/**
 * Whether Smart Routing should name a server in the "Available servers" roster
 * of its meta-tool descriptions: it can serve tool requests and is healthy,
 * meaning connected, or an on-demand server that is asleep rather than failing.
 * A sleeping on-demand server has no recorded error; one whose last start
 * failed keeps that error until a later wake-up succeeds. Such a server stays
 * reachable through search_tools and call_tool (a call retries the wake-up);
 * it is only left out of the advertised roster (#1567).
 */
export const shouldAdvertiseServer = (serverInfo: ServerInfo): boolean =>
  canServeToolRequests(serverInfo) && (serverInfo.status === 'connected' || !serverInfo.error);
