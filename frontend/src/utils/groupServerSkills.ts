import type { IGroupServerConfig, Server } from '@/types';
import type { SelectableCapability } from './capabilitySelection';

/** The server list carries at most this many Skills per server. */
export const SKILL_LIST_LIMIT = 200;

export interface ServerSkillItem extends SelectableCapability {
  name: string;
  /** Whether the server published the Skill when it was last asked. */
  listed: boolean;
}

/** Whether the resource selection of a group server leaves out a Skill. */
export const isSkillBlocked = ({ resources }: IGroupServerConfig, uri: string) =>
  Array.isArray(resources) && !resources.includes(uri);

/** Whether a group server offers a Skill: both of its selections must allow it. */
export const servesSkill = (config: IGroupServerConfig, uri: string) =>
  !isSkillBlocked(config, uri) && (!Array.isArray(config.skills) || config.skills.includes(uri));

/**
 * The Skills to choose from. Selected Skills that the server does not list at the
 * moment stay in the list, so that saving the group does not silently drop them.
 */
export const serverSkillItems = (
  server: Server,
  ...selections: (string[] | 'all' | undefined)[]
): ServerSkillItem[] => {
  const items = new Map<string, ServerSkillItem>();
  for (const { uri, name, description } of server.upstreamSkills ?? [])
    items.set(uri, { value: uri, name, description, listed: true });
  for (const selection of selections)
    if (Array.isArray(selection))
      for (const uri of selection)
        if (!items.has(uri)) items.set(uri, { value: uri, name: uri, listed: false });
  return [...items.values()];
};

/**
 * Selects a Skill and lets it through the resource selection. MCPHub reads the URI of
 * a SKILL.md there as access to the files in its manifest as well.
 */
export const allowSkill = (config: IGroupServerConfig, uri: string): IGroupServerConfig => {
  const add = (selection: string[] | 'all' | undefined) =>
    Array.isArray(selection) && !selection.includes(uri) ? [...selection, uri] : selection;
  return {
    ...config,
    ...(config.resources ? { resources: add(config.resources) } : {}),
    ...(config.skills ? { skills: add(config.skills) } : {}),
  };
};

/** Selected resource URIs that the server does not list, such as allowed Skills. */
export const unlistedResources = (
  server: Server,
  ...selections: (string[] | 'all' | undefined)[]
): string[] => {
  const listed = new Set(server.resources?.map(({ uri }) => uri));
  const uris = selections.flatMap((selection) => (Array.isArray(selection) ? selection : []));
  return [...new Set(uris)].filter((uri) => !listed.has(uri));
};

/**
 * What a resource selection must include before it may be stored as "all". That would
 * also allow every Skill of the server, so the Skills count even if they are not listed.
 * Null if an unlisted entry is shown: the list may then be incomplete, for example while
 * the server is offline, so only an explicit "Select All" may allow everything.
 */
export const requiredForAllResources = (server: Server, shown: string[]): string[] | null =>
  unlistedResources(server, shown).length
    ? null
    : [...new Set([...shown, ...(server.upstreamSkills ?? []).map(({ uri }) => uri)])];

/** All Skills is the default, so it is stored as no selection at all. */
export const withSkillSelection = (
  { skills: _previous, ...config }: IGroupServerConfig,
  selection: string[] | 'all',
): IGroupServerConfig => (selection === 'all' ? config : { ...config, skills: selection });

/**
 * The server that provides a Skill which several servers of the group publish: the
 * first one in group order that offers it. Based on the Skills listed last.
 */
export const activeSkillServer = (
  uri: string,
  servers: Server[],
  configs: IGroupServerConfig[],
): string | undefined => {
  const publishers = configs.filter(({ name }) =>
    servers
      .find((server) => server.name === name)
      ?.upstreamSkills?.some((skill) => skill.uri === uri),
  );
  if (publishers.length < 2) return undefined;
  return publishers.find((config) => servesSkill(config, uri))?.name;
};
