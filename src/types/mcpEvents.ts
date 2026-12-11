export interface McpEventsSettings {
  enabled: boolean;
  authorizationUrl: string;
  serverIds: string[];
  relayUrl: string;
  relayServerIds: string[];
  callbackOrigins: string[];
  maxTtlMs: number;
}

export interface McpEventSubscriptionSummary {
  id: string;
  event: string;
  group: string;
  server: string;
  expiresAt: number;
}
