import type { User } from '../types';

/** One role the user forms can offer. */
export interface RoleOption {
  /** Identifier the provider understands; passed back to `buildRolePayload`. */
  id: string;
  /** Machine-readable slug, shown when no display name is available. */
  slug: string;
  /** Display name, used when `labelKey` is absent. */
  name: string;
  /** Translation key for the display name; takes precedence over `name`. */
  labelKey?: string;
  /** Whether the role grants administrator rights. */
  isAdministrator: boolean;
}

/** Everything the role control needs, loaded in one call. */
export interface RoleSnapshot {
  roles: RoleOption[];
  /**
   * Role assigned to the edited user, or the default for a new user. `null`
   * means the operator has to choose.
   */
  selectedRoleId: string | null;
}

/**
 * Supplies the roles the user forms offer and the request fields that carry a
 * role.
 *
 * The dashboard renders the role control and never writes a role itself, so a
 * deployment that manages roles elsewhere can register a provider instead of
 * the built-in one. A role travels in the same request as the rest of the user
 * payload, so a provider never needs a second call. Follows the multi-strategy
 * SPI contract: unique ID, idempotent unregister, and callers fail closed when
 * the choice is ambiguous.
 */
export interface RoleProvider {
  /** Unique provider ID. `'legacy'` is reserved for the built-in provider. */
  id: string;
  /** Loads the roles to offer and the role already selected for `user`. */
  loadRoles(user?: User): Promise<RoleSnapshot>;
  /** Request fields that carry `roleId` in the user create or update payload. */
  buildRolePayload(roleId: string): Record<string, unknown>;
  /** Roles of the listed users, keyed by username, in one call. */
  getRolesForUsers(users: User[]): Promise<Record<string, RoleOption>>;
}
