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
