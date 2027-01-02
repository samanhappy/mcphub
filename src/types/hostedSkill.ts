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

/** An upstream Skill on the standalone Skills page. `server` is the one that serves it. */
export interface AccessibleSkillSource extends GroupSkillSource {
  /**
   * The files the serving manifest publishes, relative to the Skill root. Absent when the
   * manifest is dynamic and cannot name them before the server lists a directory.
   */
  files?: Array<{ path: string; size: number }>;
}

export interface AccessibleSkillPreview {
  skills: AccessibleSkillSource[];
  /** Servers that are offline or did not return their Skills. */
  unavailableServers: string[];
}
