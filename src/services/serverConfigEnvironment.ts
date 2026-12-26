import { expandEnvVars, replaceEnvVars } from '../config/index.js';
import { getUserDao } from '../dao/index.js';
import { hasCredentialTemplate } from '../utils/credentialTemplate.js';
import { validateAuthorizationParams } from '../utils/oauthAuthorizationParams.js';
import type { ServerConfig } from '../types/index.js';

/** PATH given to stdio children: the inherited PATH with its references expanded. */
export const resolveStdioPath = (): string => expandEnvVars(process.env.PATH ?? '');

/** Ownerless operator configuration is trusted; missing owners fail closed. */
export const getServerEnvironment = async (
  config: ServerConfig,
): Promise<Record<string, string>> => {
  const trusted =
    !config.owner || (await getUserDao().findByUsername(config.owner))?.isAdmin === true;
  const source = trusted ? process.env : {};
  return {
    ...(source as Record<string, string>),
    ...(hasCredentialTemplate(config) ? config.env : replaceEnvVars(config.env || {}, source)),
  };
};

export const expandServerConfig = async <T extends ServerConfig>(config: T): Promise<T> => {
  const {
    owner,
    visibility,
    sharedWithUsers,
    sharedWithUserGroups,
    tags,
    repositoryUrl,
    documentationUrl,
    credentialTemplate,
    ...transportConfig
  } = config;
  validateAuthorizationParams(config.oauth?.authorizationParams);
  // Authorization and catalog metadata are literal and must never be controlled by expansion values.
  // Credential slots are declarations too; expansion would also trim a slot prefix such as "Bearer ".
  const expanded = replaceEnvVars(transportConfig, await getServerEnvironment(config));
  if (config.tools && expanded.tools) {
    expanded.tools = Object.fromEntries(
      Object.entries(expanded.tools).map(([toolName, toolConfig]) => {
        const literalTags = config.tools?.[toolName]?.tags;
        if (!Array.isArray(literalTags) || !toolConfig || typeof toolConfig !== 'object') {
          return [toolName, toolConfig];
        }
        return [toolName, { ...toolConfig, tags: [...literalTags] }];
      }),
    );
  }
  return {
    ...expanded,
    owner,
    visibility,
    sharedWithUsers,
    sharedWithUserGroups,
    ...(credentialTemplate !== undefined ? { credentialTemplate } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(repositoryUrl !== undefined ? { repositoryUrl } : {}),
    ...(documentationUrl !== undefined ? { documentationUrl } : {}),
  } as T;
};

/**
 * Which of `names` the configuration refers to although they have no value for
 * its owner, so that they would expand to an empty string.
 */
export const findMissingVariables = async (
  config: ServerConfig,
  names: readonly string[],
): Promise<string[]> => {
  if (names.length === 0) return [];
  const missing = new Set<string>();
  const environment = await getServerEnvironment(config);
  replaceEnvVars(
    config,
    new Proxy(environment, {
      get: (values, name: string) => {
        if (!values[name]) missing.add(name);
        return values[name];
      },
    }),
  );
  return names.filter((name) => missing.has(name));
};
