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
  | { type: 'github' | 'skills-sh'; url: string; commit: string };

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

export const MAX_SKILL_PREVIEW_BYTES = 512 * 1024;

export type SkillPreview =
  | { kind: 'text'; text: string }
  | { kind: 'image'; mimeType: 'image/png' | 'image/jpeg'; base64: string }
  | { kind: 'binary' | 'too-large' };
