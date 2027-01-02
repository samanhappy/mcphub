import { isValidRouteKey } from './routeMembers';
import type { ServerConfig, ServerFormData } from '../types';
import { isValidServerName } from './serverName';
import { parseOAuthRelayForm } from './oauthRelayForm';

export type ServerType = 'stdio' | 'sse' | 'streamable-http' | 'openapi' | 'graphql' | 'route';

export type ServerFormTab = 'connection' | 'auth' | 'access' | 'runtime';

export interface ServerFormConfiguredTabs {
  connection: boolean;
  auth: boolean;
  access: boolean;
  runtime: boolean;
}

export interface ServerFormValidationIssue {
  tab: ServerFormTab;
  messageKey: string;
  focusId?: string;
}

export const countServerMetadataFields = (
  formData: Pick<ServerFormData, 'description' | 'tags' | 'repositoryUrl' | 'documentationUrl'>,
): number => {
  let count = 0;
  if (formData.description?.trim()) count += 1;
  if ((formData.tags?.length ?? 0) > 0) count += 1;
  if (formData.repositoryUrl?.trim()) count += 1;
  if (formData.documentationUrl?.trim()) count += 1;
  return count;
};

export const hasServerMetadata = (
  formData: Pick<ServerFormData, 'description' | 'tags' | 'repositoryUrl' | 'documentationUrl'>,
): boolean => countServerMetadataFields(formData) > 0;

export const getAvailableServerFormTabs = (serverType: ServerType): ServerFormTab[] => {
  if (serverType === 'route') {
    return ['connection', 'access'];
  }
  // Neither source has an MCP transport, so the runtime tab has nothing to show.
  if (serverType === 'openapi' || serverType === 'graphql') {
    return ['connection', 'auth', 'access'];
  }
  return ['connection', 'auth', 'access', 'runtime'];
};

export const isValidHttpUrl = (value: string): boolean => {
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return Boolean(parsed.protocol && parsed.host);
  } catch {
    return false;
  }
};

export const getServerFormConfiguredTabs = ({
  formData,
  serverType,
  relayOrigins = '',
  relayMetadata = '',
}: {
  formData: ServerFormData;
  serverType: ServerType;
  relayOrigins?: string;
  relayMetadata?: string;
}): ServerFormConfiguredTabs => {
  let auth: boolean;

  if (serverType === 'route') {
    auth = false;
  } else if (serverType === 'openapi') {
    const isPersonalOAuth = formData.oauth?.identityMode === 'personal';
    auth =
      isPersonalOAuth ||
      Boolean(formData.openapi?.securityType && formData.openapi.securityType !== 'none') ||
      Boolean(formData.openapi?.specSecurityType && formData.openapi.specSecurityType !== 'none') ||
      Boolean(formData.openapi?.cookieSession) ||
      Boolean(formData.openapi?.passthroughHeaders?.trim());
  } else if (serverType === 'graphql') {
    auth =
      Boolean(formData.graphql?.securityType && formData.graphql.securityType !== 'none') ||
      Boolean(formData.graphql?.passthroughHeaders?.trim());
  } else {
    const oauth = formData.oauth;
    const hasOAuth =
      oauth?.enabled === false ||
      oauth?.identityMode === 'personal' ||
      Boolean(oauth?.clientId?.trim()) ||
      Boolean(oauth?.clientSecret?.trim()) ||
      Boolean(oauth?.allowInsecureTokenEndpoint) ||
      Boolean(oauth?.authorizationRelay) ||
      Boolean(relayOrigins.trim()) ||
      Boolean(relayMetadata.trim());
    const hasPassthrough =
      (serverType === 'sse' || serverType === 'streamable-http') &&
      Boolean(formData.passthroughHeaders?.trim());
    auth = hasOAuth || hasPassthrough;
  }

  const access =
    Boolean(formData.visibility && formData.visibility !== 'private') ||
    (formData.credentialTemplate?.length ?? 0) > 0;

  let runtime = false;
  if (serverType !== 'openapi' && serverType !== 'graphql' && serverType !== 'route') {
    const opts = formData.options;
    const hasCustomOptions =
      (opts?.timeout !== undefined && opts.timeout !== 60000) ||
      opts?.maxTotalTimeout !== undefined ||
      opts?.maxBufferSize !== undefined ||
      opts?.resetTimeoutOnProgress === false;
    const hasKeepAlive =
      (serverType === 'sse' || serverType === 'streamable-http') &&
      Boolean(formData.keepAlive?.enabled);
    const hasLifecycle =
      ((serverType === 'stdio' || serverType === 'streamable-http') &&
        formData.proxySkills === false) ||
      Boolean(formData.perSessionClient) ||
      (serverType === 'stdio' && Boolean(formData.startOnDemand));
    const hasStaging = serverType === 'stdio' && Boolean(formData.staging?.adapter);
    runtime = hasCustomOptions || hasKeepAlive || hasLifecycle || hasStaging;
  }

  return {
    connection: false,
    auth,
    access,
    runtime,
  };
};

export const validateServerForm = ({
  formData,
  serverType,
  initialServerName,
  initialConfig,
  relayOrigins = '',
  relayMetadata = '',
}: {
  formData: ServerFormData;
  serverType: ServerType;
  initialServerName?: string | null;
  initialConfig?: ServerConfig | null;
  relayOrigins?: string;
  relayMetadata?: string;
}): ServerFormValidationIssue | null => {
  const trimmedName = formData.name.trim();
  if (!trimmedName) {
    return {
      tab: 'connection',
      messageKey: 'server.validationNameRequired',
      focusId: 'server-name',
    };
  }

  // Enforce MCP tool-name charset on create and rename; allow no-op edit of legacy names.
  const isNameChanging = !initialServerName || formData.name !== initialServerName;
  if (isNameChanging && !isValidServerName(formData.name)) {
    return {
      tab: 'connection',
      messageKey: 'server.nameInvalid',
      focusId: 'server-name',
    };
  }

  if (serverType === 'stdio') {
    if (!formData.command.trim()) {
      return {
        tab: 'connection',
        messageKey: 'server.validationCommandRequired',
        focusId: 'server-command',
      };
    }
  } else if (serverType === 'sse' || serverType === 'streamable-http') {
    if (!isValidHttpUrl(formData.url)) {
      return {
        tab: 'connection',
        messageKey: 'server.validationUrlRequired',
        focusId: 'server-url',
      };
    }
  } else if (serverType === 'graphql') {
    if (!isValidHttpUrl(formData.graphql?.endpoint || '')) {
      return {
        tab: 'connection',
        messageKey: 'server.validationGraphQLEndpointRequired',
        focusId: 'graphql-endpoint',
      };
    }
    const operations = formData.graphql?.operations ?? [];
    const usesFileSource =
      formData.graphql?.schemaInputMode === 'path' ||
      operations.some((operation) => operation.inputMode === 'path');
    if (usesFileSource && !formData.graphql?.root?.trim()) {
      return {
        tab: 'connection',
        messageKey: 'server.validationGraphQLRootRequired',
        focusId: 'graphql-root',
      };
    }
    if (formData.graphql?.schemaInputMode === 'path') {
      if (!formData.graphql.schemaPath?.trim()) {
        return {
          tab: 'connection',
          messageKey: 'server.validationGraphQLSchemaPathRequired',
          focusId: 'graphql-schema-path',
        };
      }
    } else if (!formData.graphql?.schema?.trim()) {
      return {
        tab: 'connection',
        messageKey: 'server.validationGraphQLSchemaRequired',
        focusId: 'graphql-schema',
      };
    }
    if (operations.length === 0) {
      return {
        tab: 'connection',
        messageKey: 'server.validationGraphQLOperationsRequired',
        focusId: 'graphql-operations',
      };
    }
    for (let i = 0; i < operations.length; i += 1) {
      const operation = operations[i];
      const missing =
        operation.inputMode === 'path'
          ? !operation.path?.trim()
          : !operation.document?.trim();
      if (missing) {
        return {
          tab: 'connection',
          messageKey:
            operation.inputMode === 'path'
              ? 'server.validationGraphQLOperationPathRequired'
              : 'server.validationGraphQLOperationRequired',
          focusId: `graphql-operation-${i}`,
        };
      }
    }
  } else if (serverType === 'route') {
    const members = (formData.route?.members ?? []).filter(
      (entry) => entry.synonym.trim() || entry.serverName.trim(),
    );
    if (members.length === 0) {
      return {
        tab: 'connection',
        messageKey: 'server.validationRouteMembersRequired',
        focusId: 'route-member-synonym-0',
      };
    }
    const seenSynonyms = new Set<string>();
    const memberServers = new Set<string>();
    for (let i = 0; i < members.length; i += 1) {
      const synonym = members[i].synonym.trim();
      const serverName = members[i].serverName.trim();
      if (!synonym || !serverName) {
        return {
          tab: 'connection',
          messageKey: 'server.validationRouteMemberIncomplete',
          focusId: !synonym ? `route-member-synonym-${i}` : `route-member-server-${i}`,
        };
      }
      if (!isValidRouteKey(synonym)) {
        return {
          tab: 'connection',
          messageKey: 'server.validationRouteInvalidSynonym',
          focusId: `route-member-synonym-${i}`,
        };
      }
      if (seenSynonyms.has(synonym)) {
        return {
          tab: 'connection',
          messageKey: 'server.validationRouteDuplicateSynonym',
          focusId: `route-member-synonym-${i}`,
        };
      }
      seenSynonyms.add(synonym);
      memberServers.add(serverName);
    }
    const primary = formData.route?.primary?.trim() || '';
    if (!primary || !memberServers.has(primary)) {
      return {
        tab: 'connection',
        messageKey: 'server.validationRoutePrimaryRequired',
        focusId: 'route-primary',
      };
    }
    const defaultRoute = formData.route?.defaultRoute?.trim() || '';
    if (defaultRoute && !seenSynonyms.has(defaultRoute)) {
      return {
        tab: 'connection',
        messageKey: 'server.validationRouteDefaultInvalid',
        focusId: 'route-default',
      };
    }
  } else if (serverType === 'openapi') {
    if (formData.openapi?.inputMode === 'schema') {
      const schema = formData.openapi.schema?.trim() || '';
      if (!schema) {
        return {
          tab: 'connection',
          messageKey: 'server.validationOpenApiSchemaRequired',
          focusId: 'openapi-schema',
        };
      }
      try {
        JSON.parse(schema);
      } catch {
        return {
          tab: 'connection',
          messageKey: 'server.validationOpenApiSchemaInvalid',
          focusId: 'openapi-schema',
        };
      }
    } else if (!isValidHttpUrl(formData.openapi?.url || '')) {
      return {
        tab: 'connection',
        messageKey: 'server.validationOpenApiUrlRequired',
        focusId: 'openapi-url',
      };
    }
  }

  // Auth & Security validations
  if (serverType === 'openapi' && formData.oauth?.identityMode === 'personal') {
    const metadata = formData.oauth.authorizationServerMetadata;
    const clientId = formData.oauth.clientId?.trim() || '';
    const authEndpoint =
      (metadata?.authorization_endpoint ?? formData.oauth.authorizationEndpoint ?? '').trim();
    const tokenEndpoint =
      (metadata?.token_endpoint ?? formData.oauth.tokenEndpoint ?? '').trim();
    if (!clientId || !isValidHttpUrl(authEndpoint) || !isValidHttpUrl(tokenEndpoint)) {
      return {
        tab: 'auth',
        messageKey: 'server.validationPersonalOAuthRequired',
        focusId: 'openapi-personal-oauth-clientId',
      };
    }
  }

  if (
    (serverType === 'sse' || serverType === 'streamable-http') &&
    formData.oauth?.enabled !== false &&
    formData.oauth?.identityMode === 'personal' &&
    formData.oauth?.authorizationRelay
  ) {
    try {
      parseOAuthRelayForm(relayOrigins, relayMetadata);
    } catch (err) {
      return {
        tab: 'auth',
        messageKey:
          err instanceof Error && err.message.startsWith('server.oauth.relay')
            ? err.message
            : 'server.oauth.relayMetadataInvalid',
        focusId:
          err instanceof Error && err.message.includes('Origin')
            ? 'oauthRelayOrigins'
            : 'oauthRelayMetadata',
      };
    }
  }

  // Access & Credential Slots validations
  for (let i = 0; i < (formData.credentialTemplate?.length || 0); i += 1) {
    const slot = formData.credentialTemplate![i];
    if (!slot.name?.trim()) {
      return {
        tab: 'access',
        messageKey: 'server.validationCredentialSlotNameRequired',
        focusId: `credential-slot-name-${i}`,
      };
    }
    // Mirrors the backend rule: visible ASCII up to 64 characters, not starting with a space.
    if (
      serverType !== 'stdio' &&
      slot.target !== 'url' &&
      slot.prefix &&
      !/^[\x21-\x7e][\x20-\x7e]{0,63}$/.test(slot.prefix)
    ) {
      return {
        tab: 'access',
        messageKey: 'server.validationCredentialSlotPrefixInvalid',
        focusId: `credential-slot-prefix-${i}`,
      };
    }
    if (slot.target === 'url') {
      const hasAllowed = (slot.allowed || []).some((entry) => entry.trim().length > 0);
      if (!hasAllowed) {
        return {
          tab: 'access',
          messageKey: 'server.validationCredentialSlotAllowedRequired',
          focusId: `credential-slot-allowed-${i}`,
        };
      }
    }
  }

  // Runtime & Advanced validations
  // Preserve unchanged stored numeric settings so editing unrelated fields
  // (e.g. description or visibility) never blocks valid persisted configs.
  if (serverType !== 'openapi' && serverType !== 'graphql') {
    const timeout = formData.options?.timeout;
    const isUnchangedTimeout =
      timeout !== undefined && initialConfig?.options?.timeout === timeout;
    if (
      timeout !== undefined &&
      !isUnchangedTimeout &&
      (!Number.isFinite(timeout) || timeout < 1000)
    ) {
      return {
        tab: 'runtime',
        messageKey: 'server.validationTimeoutRange',
        focusId: 'timeout',
      };
    }

    const maxTotalTimeout = formData.options?.maxTotalTimeout;
    const isUnchangedMaxTotal =
      maxTotalTimeout !== undefined && initialConfig?.options?.maxTotalTimeout === maxTotalTimeout;
    if (
      maxTotalTimeout !== undefined &&
      !isUnchangedMaxTotal &&
      (!Number.isFinite(maxTotalTimeout) || maxTotalTimeout < 1000)
    ) {
      return {
        tab: 'runtime',
        messageKey: 'server.validationMaxTotalTimeoutMin',
        focusId: 'maxTotalTimeout',
      };
    }

    const maxBufferSize = formData.options?.maxBufferSize;
    if (
      serverType === 'stdio' &&
      maxBufferSize !== undefined &&
      (!Number.isSafeInteger(maxBufferSize) || maxBufferSize <= 0)
    ) {
      return {
        tab: 'runtime',
        messageKey: 'server.validationMaxBufferSizeMin',
        focusId: 'maxBufferSize',
      };
    }

    if (
      (serverType === 'sse' || serverType === 'streamable-http') &&
      formData.keepAlive?.enabled
    ) {
      const interval = formData.keepAlive.interval;
      const isUnchangedInterval =
        interval !== undefined && initialConfig?.keepAliveInterval === interval;
      if (
        interval !== undefined &&
        !isUnchangedInterval &&
        (!Number.isFinite(interval) || interval < 5000)
      ) {
        return {
          tab: 'runtime',
          messageKey: 'server.validationKeepAliveRange',
          focusId: 'keepAliveInterval',
        };
      }
    }

    if (
      serverType === 'stdio' &&
      (formData.startOnDemand || Boolean(formData.credentialTemplate?.length))
    ) {
      const idleTimeoutMs = formData.idleTimeoutMs;
      const isUnchangedIdleTimeout =
        idleTimeoutMs !== undefined && initialConfig?.idleTimeoutMs === idleTimeoutMs;
      if (
        idleTimeoutMs !== undefined &&
        !isUnchangedIdleTimeout &&
        (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 10000)
      ) {
        return {
          tab: 'runtime',
          messageKey: 'server.validationIdleTimeoutMin',
          focusId: 'idleTimeoutMs',
        };
      }
    }
  }

  return null;
};
