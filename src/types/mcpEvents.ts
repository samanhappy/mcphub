export interface McpEventsSettings {
  enabled: boolean;
  disabledEvents?: { serverId: string; name: string }[];
  preserveEventNames?: boolean;
  resourceUpdates?: boolean;
  authorizationUrl: string;
  serverIds: string[];
  relayUrl: string;
  streamServerIds?: string[];
  bridgeServerIds?: string[];
  relayServerIds: string[];
  callbackOrigins: string[];
  chatgptCallbackOrigins: string[];
  maxTtlMs: number;
}

export interface McpEventSubscriptionSummary {
  id: string;
  event: string;
  group: string;
  server: string;
  streamStatus?: 'connecting' | 'online' | 'reconnecting';
  delivery?: 'push' | 'webhook';
  expiresAt: number;
}
