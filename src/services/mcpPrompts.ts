import type { Client } from '../clients/mcpSdkClient.js';
import type { IGroupServerConfig, ServerInfo } from '../types/index.js';
import type { FilteredGroupServersResult } from '../types/mcpRouting.js';
import { getBuiltinPromptDao, getServerDao } from '../dao/index.js';
import { getNameSeparator } from '../config/index.js';
import { filterBuiltinPublication, isPublishedBuiltin } from './builtinPublication.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { getContentPolicy } from './mcpContentPolicy.js';
import {
  getGroupLookupName,
  projectNameForGroup,
  resolveNameFromGroup,
} from '../utils/mcpRouteNames.js';
import { findToolConfig } from '../utils/toolConfig.js';
import { ToolUnavailableError } from '../utils/toolUnavailableError.js';
import {
  summarizeArgumentsForLogging,
  summarizePromptForLogging,
} from '../utils/mcpRequestLogging.js';
import { formatErrorForLogging, summarizeErrorForLogging } from '../utils/serialization.js';
import { logger } from '../utils/logger.js';

interface PromptRoutingDependencies {
  getVisibleServerInfos(): ServerInfo[];
  getVisibleServerByName(name: string): ServerInfo | undefined;
  getFilteredServerInfosForGroup(group: string | undefined): Promise<FilteredGroupServersResult>;
  filterPromptsByGroup(
    group: string | undefined,
    serverName: string,
    prompts: Array<{ name: string }>,
    config?: IGroupServerConfig,
  ): Promise<Array<{ name: string }>>;
  classifyUnavailableReason(name: string): string;
  beginOnDemandToolCall(info: ServerInfo): (() => void) | undefined;
  ensureServerReady(info: ServerInfo): Promise<void>;
  readWithReconnect<T>(info: ServerInfo, read: (client: Client) => Promise<T>): Promise<T>;
}

// Normalize prompt payload to satisfy MCP ListPrompts response schema
export const normalizePromptForList = (prompt: {
  name: string;
  title?: string;
  description?: string;
  arguments?: any[];
  [key: string]: unknown;
}) => {
  return {
    ...prompt,
    name: prompt.name,
    title: prompt.title || prompt.name,
    description: prompt.description || '',
    arguments: Array.isArray(prompt.arguments) ? prompt.arguments : [],
  };
};

export const createPromptHandlers = (dependencies: PromptRoutingDependencies) => {
  const {
    getVisibleServerInfos,
    getVisibleServerByName,
    getFilteredServerInfosForGroup,
    filterPromptsByGroup,
    classifyUnavailableReason,
    beginOnDemandToolCall,
    ensureServerReady,
    readWithReconnect,
  } = dependencies;

  // Idle on-demand servers keep their cached prompts; prompts/get wakes them.
  const canServePrompts = (serverInfo: ServerInfo): boolean =>
    serverInfo.enabled !== false &&
    (serverInfo.status === 'connected' ||
      (serverInfo.config?.startOnDemand === true &&
        serverInfo.status === 'disconnected' &&
        !serverInfo.client));

  const findEnabledPromptOnServer = async (
    serverInfo: ServerInfo,
    name: string,
    allowRawName = false,
  ) => {
    if (!canServePrompts(serverInfo)) return undefined;
    const prompt = serverInfo.prompts.find(
      (item) =>
        item.name === name ||
        (allowRawName && item.name === `${serverInfo.name}${getNameSeparator()}${name}`),
    );
    if (!prompt) return undefined;
    const config = await getServerDao().findById(serverInfo.name);
    const promptConfig = findToolConfig(
      config?.prompts,
      serverInfo.name,
      prompt.name,
      serverInfo.prompts.map((item) => item.name),
    );
    return config?.enabled === false || promptConfig?.enabled === false ? undefined : prompt;
  };

  async function resolvePromptInGroup(
    group: string | undefined,
    promptName: string,
  ): Promise<{ serverInfo: ServerInfo; promptName: string } | undefined> {
    const lookupGroup = getGroupLookupName(group);
    if (!lookupGroup) {
      return undefined;
    }

    const { filteredServerInfos, serverConfigsByName } =
      await getFilteredServerInfosForGroup(lookupGroup);

    for (const serverInfo of filteredServerInfos) {
      if (!canServePrompts(serverInfo)) {
        continue;
      }

      const serverConfig = serverConfigsByName.get(serverInfo.name);
      const internalPromptName = resolveNameFromGroup(promptName, serverInfo.name, serverConfig);
      const prompt = await findEnabledPromptOnServer(serverInfo, internalPromptName);
      if (!prompt) {
        continue;
      }

      const filteredPrompts = await filterPromptsByGroup(
        lookupGroup,
        serverInfo.name,
        [prompt],
        serverConfig,
      );
      if (filteredPrompts.length === 0) {
        continue;
      }

      return { serverInfo, promptName: internalPromptName };
    }

    return undefined;
  }

  const handleGetPromptRequestImpl = async (request: any, extra: any) => {
    try {
      const { name, arguments: promptArgs } = request.params;
      const group = getMcpRequestGroup(extra);
      const policy = await getContentPolicy(group);

      // Check built-in prompts first
      const builtinPrompt = !extra?.server && (await getBuiltinPromptDao().findByName(name));
      if (builtinPrompt && (await isPublishedBuiltin(builtinPrompt, group, extra?.server))) {
        if (
          !(await policy.authorize('prompt.get', {
            id: builtinPrompt.id,
            name: builtinPrompt.name,
          }))
        ) {
          throw new ToolUnavailableError(`Prompt not available: ${name}`, 'policy-denied');
        }
        // Perform {{param}} template substitution
        let content = builtinPrompt.template;
        if (promptArgs && typeof promptArgs === 'object' && !Array.isArray(promptArgs)) {
          content = content.replace(/\{\{([^{}]+)\}\}/g, (match, key: string) =>
            Object.prototype.hasOwnProperty.call(promptArgs, key)
              ? String((promptArgs as Record<string, unknown>)[key])
              : match,
          );
        }
        return {
          messages: [
            {
              role: 'user',
              content: { type: 'text', text: content },
            },
          ],
        };
      }

      let server: ServerInfo | undefined;
      let promptNameForServer = name;
      const lookupGroup = getGroupLookupName(group);
      if (extra && extra.server) {
        const candidate = getVisibleServerByName(extra.server);
        const prompt = candidate && (await findEnabledPromptOnServer(candidate, name, true));
        if (prompt) {
          server = candidate;
          promptNameForServer = prompt.name;
        }
      } else if (lookupGroup) {
        const groupPrompt = await resolvePromptInGroup(lookupGroup, name);
        if (groupPrompt) {
          server = groupPrompt.serverInfo;
          promptNameForServer = groupPrompt.promptName;
        }
      } else {
        for (const candidate of getVisibleServerInfos()) {
          const prompt = await findEnabledPromptOnServer(candidate, name);
          if (prompt) {
            server = candidate;
            promptNameForServer = prompt.name;
            break;
          }
        }
      }
      if (!server) {
        throw new ToolUnavailableError(
          `Prompt not available: ${name}`,
          classifyUnavailableReason(name),
        );
      }

      // Remove server prefix from prompt name if present
      const separator = getNameSeparator();
      const prefix = `${server.name}${separator}`;
      const cleanPromptName = promptNameForServer.startsWith(prefix)
        ? promptNameForServer.substring(prefix.length)
        : promptNameForServer;

      if (
        !(await policy.authorize('prompt.get', { serverName: server.name, name: cleanPromptName }))
      ) {
        throw new ToolUnavailableError(`Prompt not available: ${name}`, 'policy-denied');
      }

      const promptParams = {
        name: cleanPromptName || '',
        arguments: promptArgs,
      };
      // Log the final promptParams
      logger.log('Calling getPrompt with params', {
        name: cleanPromptName || '',
        arguments: summarizeArgumentsForLogging(promptArgs),
      });
      const releaseOnDemandPrompt = beginOnDemandToolCall(server);
      try {
        if (server.config?.startOnDemand && !server.client) {
          await ensureServerReady(server);
        }
        const prompt =
          server.client &&
          (await readWithReconnect(server, (client) => client.getPrompt(promptParams)));
        logger.log('Received prompt', summarizePromptForLogging(prompt));
        if (!prompt) {
          throw new Error(`Prompt not found: ${cleanPromptName}`);
        }

        return prompt;
      } finally {
        releaseOnDemandPrompt?.();
      }
    } catch (error) {
      const unavailable =
        error instanceof ToolUnavailableError
          ? { message: error.message, reason: error.reason }
          : undefined;
      logger.error('Error handling GetPromptRequest', {
        ...summarizeErrorForLogging(error),
        ...(unavailable ? { reason: unavailable.reason } : {}),
      });
      // Surface exactly the unified message for unavailable targets (see #1103).
      const safeErrorText = unavailable ? unavailable.message : formatErrorForLogging(error);
      return {
        content: [
          {
            type: 'text',
            text: `Error: ${safeErrorText}`,
          },
        ],
        isError: true,
      };
    }
  };

  const handleListPromptsRequestImpl = async (_: any, extra: any) => {
    const group = getMcpRequestGroup(extra);
    const lookupGroup = getGroupLookupName(group);
    logger.log(`Handling ListPromptsRequest for group: ${group}`);

    // Start with built-in prompts (only enabled ones)
    const policy = await getContentPolicy(group);
    const builtinPrompts = await policy.filter(
      'prompt.discover',
      await filterBuiltinPublication(
        await getBuiltinPromptDao().findEnabled(),
        group,
        extra?.server,
      ),
      (item) => ({ id: item.id, name: item.name }),
    );
    const allPrompts: any[] = builtinPrompts.map((bp) =>
      normalizePromptForList({
        name: bp.name,
        title: bp.title,
        description: bp.description,
        arguments: bp.arguments,
      }),
    );

    const { filteredServerInfos, serverConfigsByName } =
      await getFilteredServerInfosForGroup(lookupGroup);

    for (const serverInfo of filteredServerInfos) {
      if (serverInfo.prompts && serverInfo.prompts.length > 0) {
        const groupServerConfig = serverConfigsByName.get(serverInfo.name);

        // Filter prompts based on server configuration
        const serverConfig = await getServerDao().findById(serverInfo.name);
        const runtimeNames = serverInfo.prompts.map((item) => item.name);

        let enabledPrompts = serverInfo.prompts;
        if (serverConfig && serverConfig.prompts) {
          enabledPrompts = serverInfo.prompts.filter((prompt: any) => {
            const promptConfig = findToolConfig(
              serverConfig.prompts,
              serverInfo.name,
              prompt.name,
              runtimeNames,
            );
            // If prompt is not in config, it's enabled by default
            return promptConfig?.enabled !== false;
          });
        }

        enabledPrompts = await filterPromptsByGroup(
          lookupGroup,
          serverInfo.name,
          enabledPrompts,
          groupServerConfig,
        );

        const prefix = `${serverInfo.name}${getNameSeparator()}`;
        enabledPrompts = await policy.filter('prompt.discover', enabledPrompts, (prompt) => ({
          serverName: serverInfo.name,
          name: prompt.name.startsWith(prefix) ? prompt.name.slice(prefix.length) : prompt.name,
        }));

        // Apply custom descriptions from server configuration
        const promptsWithCustomDescriptions = enabledPrompts.map((prompt: any) => {
          const promptConfig = findToolConfig(
            serverConfig?.prompts,
            serverInfo.name,
            prompt.name,
            runtimeNames,
          );
          return normalizePromptForList({
            ...prompt,
            name: projectNameForGroup(prompt.name, serverInfo.name, groupServerConfig),
            description: promptConfig?.description ?? prompt.description, // Use custom description if available
          });
        });

        allPrompts.push(...promptsWithCustomDescriptions);
      }
    }

    return {
      prompts: allPrompts,
    };
  };

  return { handleGetPromptRequestImpl, handleListPromptsRequestImpl };
};
