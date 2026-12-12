// Management-plane actions the dashboard gates its menus and controls on. The
// backend enforces every one of them independently; these constants only drive
// presentation.
export const PERMISSIONS = {
  // User management
  USERS_MANAGE: 'user.manage',
  // Settings page sections
  SETTINGS_SMART_ROUTING: 'system.config.manage',
  SETTINGS_ROUTE_CONFIG: 'system.config.manage',
  SETTINGS_INSTALL_CONFIG: 'settings.safe.manage',
  SETTINGS_SYSTEM_CONFIG: 'system.config.manage',
  SETTINGS_OAUTH_SERVER: 'system.config.manage',
  SETTINGS_EXPORT_CONFIG: 'system.config.export',
} as const;

export default PERMISSIONS;
