import { fetchWithInterceptors } from '../../utils/fetchInterceptor';
import { getApiUrl } from '../../utils/runtime';
import type {
  AuthorizationAction,
  EeApiResponse,
  EeAssignmentRecord,
  EeRoleRecord,
  RbacCatalog,
  RbacStatus,
} from './types';

/**
 * Responses are parsed here instead of through `apiGet`/`apiPost` so the HTTP
 * status survives: the backend answers unprivileged callers with a bare
 * `{ success: false, message: 'Forbidden' }`, and the UI needs the status to
 * tell "forbidden" apart from a generic failure.
 */
const request = async <T>(
  endpoint: string,
  init: RequestInit = {},
): Promise<EeApiResponse<T>> => {
  try {
    const response = await fetchWithInterceptors(getApiUrl(endpoint), init);
    let body: Record<string, unknown>;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      return {
        success: false,
        status: response.status,
        message: `HTTP ${response.status}: ${response.statusText}`,
      };
    }
    return {
      ...(body as unknown as EeApiResponse<T>),
      success: response.ok && body.success !== false,
      status: response.status,
    };
  } catch (error) {
    return {
      success: false,
      status: 0,
      message: error instanceof Error ? error.message : 'Network request failed',
    };
  }
};

const jsonInit = (method: string, payload?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
});

const get = <T>(endpoint: string): Promise<EeApiResponse<T>> =>
  request<T>(endpoint, { method: 'GET' });

const post = <T>(endpoint: string, payload?: unknown): Promise<EeApiResponse<T>> =>
  request<T>(endpoint, jsonInit('POST', payload ?? {}));

const put = <T>(endpoint: string, payload: unknown): Promise<EeApiResponse<T>> =>
  request<T>(endpoint, jsonInit('PUT', payload));

const del = <T>(endpoint: string): Promise<EeApiResponse<T>> =>
  request<T>(endpoint, { method: 'DELETE' });

export interface CreateRolePayload {
  slug: string;
  name: string;
  description?: string | null;
  permissions: AuthorizationAction[];
}

export interface UpdateRolePayload {
  name?: string;
  description?: string | null;
  permissions?: AuthorizationAction[];
}

export interface CreateRoleFormInput {
  slug: string;
  name: string;
  description?: string;
  permissions: AuthorizationAction[];
}

export interface UpdateRoleFormInput {
  name?: string;
  description?: string;
  permissions?: AuthorizationAction[];
}

/**
 * Build a strict `POST /api/ee/rbac/roles` payload containing only the
 * backend-allowlisted fields.
 */
export const buildCreateRolePayload = (input: CreateRoleFormInput): CreateRolePayload => {
  const payload: CreateRolePayload = {
    slug: input.slug.trim(),
    name: input.name.trim(),
    permissions: Array.from(new Set(input.permissions)),
  };
  if (input.description !== undefined) {
    const trimmed = input.description.trim();
    payload.description = trimmed ? trimmed : null;
  }
  return payload;
};

/**
 * Build a strict `PUT /api/ee/rbac/roles/:roleId` payload containing only
 * the backend-allowlisted fields.
 */
export const buildUpdateRolePayload = (input: UpdateRoleFormInput): UpdateRolePayload => {
  const payload: UpdateRolePayload = {};
  if (input.name !== undefined) {
    payload.name = input.name.trim();
  }
  if (input.description !== undefined) {
    const trimmed = input.description.trim();
    payload.description = trimmed ? trimmed : null;
  }
  if (input.permissions !== undefined) {
    payload.permissions = Array.from(new Set(input.permissions));
  }
  return payload;
};

const KNOWN_ERROR_TRANSLATION_KEYS: Readonly<Record<string, string>> = {
  unavailable: 'eeRbac.errors.unavailable',
  forbidden: 'eeRbac.errors.forbidden',
  'authorization-unavailable': 'eeRbac.errors.authorizationUnavailable',
  'database-unavailable': 'eeRbac.errors.databaseUnavailable',
  'invalid-body': 'eeRbac.errors.invalidBody',
  'unknown-field': 'eeRbac.errors.unknownField',
  'invalid-id': 'eeRbac.errors.invalidId',
  'invalid-role': 'eeRbac.errors.invalidRole',
  'role-slug-taken': 'eeRbac.errors.roleSlugTaken',
  'role-not-found': 'eeRbac.errors.roleNotFound',
  'builtin-role-protected': 'eeRbac.errors.builtinRoleProtected',
  'role-in-use': 'eeRbac.errors.roleInUse',
  'user-not-found': 'eeRbac.errors.userNotFound',
  'assignment-not-found': 'eeRbac.errors.assignmentNotFound',
  'last-administrator': 'eeRbac.errors.lastAdministrator',
  'is-admin-read-only': 'eeRbac.errors.isAdminReadOnly',
  'internal-error': 'eeRbac.errors.internalError',
};

/**
 * Resolve a localized error message for a Enterprise RBAC API response.
 */
export const resolveRbacErrorMessage = (
  response: Pick<EeApiResponse, 'code' | 'message' | 'status'> | null | undefined,
  t: (key: string) => string,
  fallbackKey = 'eeRbac.errors.generic',
): string => {
  const code = response?.code;
  const lookupKey = code
    ? KNOWN_ERROR_TRANSLATION_KEYS[code]
    : response?.status === 403
      ? KNOWN_ERROR_TRANSLATION_KEYS.forbidden
      : undefined;
  if (lookupKey) {
    const translated = t(lookupKey);
    if (translated && translated !== lookupKey) {
      return translated;
    }
  }
  if (response?.message) {
    return response.message;
  }
  return t(fallbackKey);
};

// --- Catalog & status ---

export const getRbacCatalog = (): Promise<EeApiResponse<RbacCatalog>> =>
  get<RbacCatalog>('/rbac/catalog');

export const getRbacStatus = (): Promise<EeApiResponse<RbacStatus>> =>
  get<RbacStatus>('/rbac/status');

// --- Roles ---

export const listRoles = (): Promise<EeApiResponse<EeRoleRecord[]>> =>
  get<EeRoleRecord[]>('/rbac/roles');

export const createRole = (
  input: CreateRoleFormInput,
): Promise<EeApiResponse<EeRoleRecord>> =>
  post<EeRoleRecord>('/rbac/roles', buildCreateRolePayload(input));

export const updateRole = (
  roleId: string,
  input: UpdateRoleFormInput,
): Promise<EeApiResponse<EeRoleRecord>> =>
  put<EeRoleRecord>(
    `/rbac/roles/${encodeURIComponent(roleId)}`,
    buildUpdateRolePayload(input),
  );

export const deleteRole = (
  roleId: string,
): Promise<EeApiResponse<{ deleted: boolean; roleId: string }>> =>
  del<{ deleted: boolean; roleId: string }>(`/rbac/roles/${encodeURIComponent(roleId)}`);

// --- Assignments ---

export interface EeUserRoles {
  roles: EeRoleRecord[];
  assignments: EeAssignmentRecord[];
}

export const getUserRoles = (): Promise<EeApiResponse<EeUserRoles>> =>
  get<EeUserRoles>('/rbac/user-roles');

export const listAssignments = (): Promise<
  EeApiResponse<EeAssignmentRecord[]>
> => get<EeAssignmentRecord[]>('/rbac/assignments');
