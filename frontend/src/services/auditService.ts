import { apiDelete, apiGet } from '@/utils/fetchInterceptor';
import type {
  ApiResponse,
  AuditCleanupResult,
  AuditEvent,
  AuditEventFilter,
  AuditPagination,
} from '@/types';

/**
 * Check if configuration audit logging is available (PostgreSQL database mode only, admin only).
 */
export const checkAuditAvailable = async (): Promise<boolean> => {
  try {
    const response = await apiGet<ApiResponse<{ available?: boolean }>>('/audit/available');
    return Boolean(response?.data?.available);
  } catch (error) {
    console.error('Error checking audit availability:', error);
    return false;
  }
};

const buildAuditQueryString = (
  limit: number,
  filter?: AuditEventFilter,
  cursor?: string,
): string => {
  const params = new URLSearchParams();
  params.set('limit', String(limit));

  if (cursor) {
    params.set('cursor', cursor);
  }
  if (filter?.actor?.trim()) {
    params.set('actor', filter.actor.trim());
  }
  if (filter?.actionPrefix?.trim()) {
    params.set('actionPrefix', filter.actionPrefix.trim());
  }
  if (filter?.targetType) {
    params.set('targetType', filter.targetType);
  }
  if (filter?.targetId?.trim()) {
    params.set('targetId', filter.targetId.trim());
  }
  if (filter?.startDate) {
    params.set('startDate', filter.startDate);
  }
  if (filter?.endDate) {
    params.set('endDate', filter.endDate);
  }

  return params.toString();
};

/**
 * Query configuration audit events using stable keyset cursor pagination.
 */
export const getAuditEvents = async (
  filter?: AuditEventFilter,
  limit = 50,
  cursor?: string,
): Promise<ApiResponse<AuditEvent[]> & { pagination?: AuditPagination }> => {
  const queryString = buildAuditQueryString(limit, filter, cursor);
  return await apiGet(`/audit?${queryString}`);
};

/**
 * Delete expired audit events according to configured or explicit retention days.
 */
export const cleanupAuditEvents = async (
  days?: number,
): Promise<ApiResponse<AuditCleanupResult>> => {
  const query = days !== undefined ? `?days=${encodeURIComponent(String(days))}` : '';
  return await apiDelete(`/audit/cleanup${query}`);
};
