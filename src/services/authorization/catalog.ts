import type { AuthorizationAction } from './types.js';

/**
 * Management-plane actions the dashboard may consult for menu and control
 * visibility. Data-plane actions (discovery, invocation, content reads) are
 * deliberately absent: management permissions never govern the MCP surface.
 */
export const MANAGEMENT_ACTIONS: readonly AuthorizationAction[] = [
  'server.list',
  'server.create',
  'server.manage',
  'server.manage.all',
  'group.read',
  'group.create',
  'group.manage',
  'group.manage.all',
  'prompt.list',
  'prompt.manage',
  'resource.list',
  'resource.manage',
  'skill.list',
  'skill.create',
  'skill.manage',
  'skill.manage.all',
  'template.export',
  'template.import',
  'settings.read',
  'settings.safe.manage',
  'cost.read',
  'market.read',
  'cloud.read',
  'registry.read',
  'policy.read',
  'policy.manage',
  'role.read',
  'role.manage',
  'binding.read',
  'binding.manage',
  'credential.self.read',
  'credential.self.manage',
  'credential.manage',
  'key.self.read',
  'key.self.create',
  'key.self.manage',
  'key.manage',
  'oauth.client.read',
  'oauth.client.create',
  'oauth.client.self.manage',
  'oauth.client.manage',
  'user.read',
  'user.manage',
  'activity.read',
  'audit.read',
  'audit.export',
  'audit.manage',
  'diagnostics.read',
  'diagnostics.manage',
  'system.config.read',
  'system.config.manage',
  'system.config.export',
  'cloud.tool.invoke',
];

/**
 * Actions whose outcome depends on the target resource. A capability report can
 * only say the caller may act on resources they own, never that a specific
 * resource is permitted — the route gate still decides that.
 */
export const RESOURCE_SCOPED_ACTIONS: ReadonlySet<AuthorizationAction> = new Set<AuthorizationAction>(
  ['server.manage', 'group.manage', 'skill.manage', 'key.self.manage', 'oauth.client.self.manage'],
);

export type CapabilityState = 'allow' | 'scoped' | 'deny';
