export const SKILLS_DELIVERY_MODES = ['native', 'tools', 'both', 'off'] as const;
export type SkillsDeliveryMode = (typeof SKILLS_DELIVERY_MODES)[number];

export const isSkillsDeliveryMode = (value: unknown): value is SkillsDeliveryMode =>
  SKILLS_DELIVERY_MODES.some((mode) => mode === value);

export type SkillVisibility = 'private' | 'group' | 'public';

export interface SkillAccess {
  visibility: SkillVisibility;
  sharedWithUsers?: string[];
  sharedWithUserGroups?: string[];
}

export interface SkillPublication {
  enabled: boolean;
  global: boolean;
  groupIds: string[];
}

export interface SkillPublicationUpdate extends SkillPublication {
  visibility?: SkillVisibility;
  sharedWithUsers?: string[];
  sharedWithUserGroups?: string[];
}

export interface GroupSkillChanges {
  add: string[];
  remove: string[];
}

export type HostedSkillSource =
  | { type: 'directory'; name: string }
  | {
      type: 'github' | 'skills-sh';
      url: string;
      commit: string;
      /**
       * Content `version` of the last import or same-source refresh. Local uploads keep it, so a
       * later update check can tell local edits from upstream changes. Missing on older records.
       */
      baseVersion?: string;
    };

export interface SkillSearchResult {
  name: string;
  source: string;
  url: string;
  installs: number | null;
}

export const REPOSITORY_PREVIEW_PATH = '/skills/import/repository/preview';

export interface RepositorySkill {
  /** Repository-relative directory. An empty string selects the repository root. */
  path: string;
  name: string;
  description: string;
  fileCount: number;
  size: number;
  conflict: boolean;
  tooling: boolean;
}

export type SkippedSkillCode =
  | 'frontmatter_missing'
  | 'frontmatter_invalid'
  | 'name_invalid'
  | 'name_mismatch'
  | 'description_invalid'
  | 'nested_invalid'
  | 'unsafe_entry'
  | 'too_large'
  | 'symlink'
  | 'submodule'
  | 'manifest_misnamed'
  | 'root_covers_repository'
  | 'duplicate_name';

export interface SkippedSkill {
  path: string;
  code: SkippedSkillCode;
  message: string;
  keptPath?: string;
  identical?: boolean;
}

export interface SkillRepositoryScan {
  repo: string;
  ref: string;
  path: string;
  commit: string;
  skills: RepositorySkill[];
  skipped: SkippedSkill[];
}

export interface SkillFile {
  path: string;
  uri: string;
  digest: string;
  size: number;
}

export interface SkillEntry {
  uri: string;
  frontmatter: Record<string, unknown> & { name: string; description: string };
  resources: Array<Omit<SkillFile, 'path'>>;
}

export interface HostedSkill extends SkillPublication, SkillAccess {
  id: string;
  name: string;
  description: string;
  owner: string;
  source: HostedSkillSource;
  version: string;
  files: SkillFile[];
}

/** Who created a Skill revision. Never contains credentials. */
export interface SkillRevisionActor {
  username: string;
  via: string;
  keyId?: string;
  keyName?: string;
}

export interface SkillRevision {
  revision: number;
  version: string;
  createdAt?: string;
  actor?: SkillRevisionActor;
  restoredFrom?: number;
  current: boolean;
  fileCount: number;
  size: number;
}

export const MAX_SKILL_PREVIEW_BYTES = 512 * 1024;

export type SkillPreview =
  | { kind: 'text'; text: string }
  | { kind: 'image'; mimeType: 'image/png' | 'image/jpeg'; base64: string }
  | { kind: 'binary' | 'too-large' };

/** A Skill that a group endpoint serves. `server` is absent for hosted Skills. */
export interface GroupSkillSource {
  uri: string;
  name: string;
  description: string;
  server?: string;
  /** Other member servers that publish the same URI and are not used for it. */
  alsoProvidedBy?: string[];
}

export interface GroupSkillPreview {
  skills: GroupSkillSource[];
  /** Member servers that are offline or did not return their Skills. */
  unavailableServers: string[];
}
