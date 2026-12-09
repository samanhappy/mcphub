import { apiDelete, apiGet, fetchWithInterceptors } from '@/utils/fetchInterceptor';
import { getApiUrl } from '@/utils/runtime';
import type {
  ApiResponse,
  AuditCleanupResult,
  AuditEvent,
  AuditEventFilter,
  AuditPagination,
} from '@/types';

export type AuditExportFormat = 'jsonl' | 'csv';

export interface AuditExportResult {
  blob: Blob;
  filename: string;
  count: number;
  truncated: boolean;
}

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

const appendAuditFilterParams = (params: URLSearchParams, filter?: AuditEventFilter): void => {
  if (filter?.actor !== undefined && filter.actor.length > 0) {
    params.set('actor', filter.actor);
  }
  if (filter?.actionPrefix?.trim()) {
    params.set('actionPrefix', filter.actionPrefix.trim());
  }
  if (filter?.targetType) {
    params.set('targetType', filter.targetType);
  }
  if (filter?.targetId !== undefined && filter.targetId.length > 0) {
    params.set('targetId', filter.targetId);
  }
  if (filter?.startDate) {
    params.set('startDate', filter.startDate);
  }
  if (filter?.endDate) {
    params.set('endDate', filter.endDate);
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
  appendAuditFilterParams(params, filter);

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

const parseContentDispositionFilename = (
  header: string | null,
  fallback: string,
): string => {
  if (!header) return fallback;
  const match = header.match(/filename="([^"]+)"/i);
  return match?.[1] || fallback;
};

/**
 * Export configuration audit events as JSONL or CSV using the current filters.
 */
export const exportAuditEvents = async (
  format: AuditExportFormat,
  filter?: AuditEventFilter,
): Promise<AuditExportResult> => {
  const params = new URLSearchParams();
  params.set('format', format);
  appendAuditFilterParams(params, filter);

  const response = await fetchWithInterceptors(getApiUrl(`/audit/export?${params.toString()}`), {
    method: 'GET',
  });

  if (!response.ok) {
    let message = `HTTP error! status: ${response.status}`;
    try {
      const errJson = await response.json();
      if (errJson?.message) {
        message = errJson.message;
      }
    } catch {
      // Ignore JSON parse failure on non-JSON error responses
    }
    throw new Error(message);
  }

  const blob = await response.blob();
  const fallbackName = `mcphub-audit-${new Date().toISOString().slice(0, 10)}.${format}`;
  const filename = parseContentDispositionFilename(
    response.headers.get('Content-Disposition'),
    fallbackName,
  );
  const count = Number(response.headers.get('X-Audit-Export-Count') ?? '0') || 0;
  const truncated = response.headers.get('X-Audit-Export-Truncated') === 'true';

  return { blob, filename, count, truncated };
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
