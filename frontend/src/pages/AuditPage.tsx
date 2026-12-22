import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  RefreshCw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import AppLoading from '@/components/ui/AppLoading';
import { Select } from '@/components/ui/Select';
import { useAuth } from '@/contexts/AuthContext';
import { useRuntimeSettings } from '@/contexts/SettingsContext';
import { useToast } from '@/contexts/ToastContext';
import { useCapabilities } from '@/hooks/useCapabilities';
import {
  type AuditExportFormat,
  checkAuditAvailable,
  cleanupAuditEvents,
  exportAuditEvents,
  getAuditEvents,
} from '@/services/auditService';
import { canPerform } from '@/services/capabilityService';
import type { AuditEvent, AuditEventFilter, AuditPagination, AuditTargetType } from '@/types';

const ACTION_PREFIX_SUGGESTIONS = [
  'auth.',
  'server.',
  'group.',
  'key.',
  'user.admin.',
  'config.',
  'template.',
  'skill.',
];

const TARGET_TYPES: AuditTargetType[] = [
  'server',
  'group',
  'bearer_key',
  'user',
  'system_config',
  'template',
  'skill',
];

const PAGE_SIZE_OPTIONS = [25, 50, 100] as const;

const formatTimestamp = (value: string): string => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
};

const toIsoOrUndefined = (localValue: string): string | undefined => {
  if (!localValue.trim()) return undefined;
  const parsed = new Date(localValue);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
};

const AuditPage: React.FC = () => {
  const { t } = useTranslation();
  const [available, setAvailable] = useState<boolean>();

  useEffect(() => {
    let active = true;
    void checkAuditAvailable().then((enabled) => {
      if (active) setAvailable(enabled);
    });
    return () => {
      active = false;
    };
  }, []);

  if (available === undefined) {
    return <AppLoading />;
  }

  if (!available) {
    return (
      <div className="space-y-4">
        <div>
          <h1 className="hub-h1">{t('audit.title')}</h1>
          <p className="hub-sub">{t('audit.subtitle')}</p>
        </div>
        <div className="hub-card flex items-start gap-3 p-6">
          <ShieldAlert
            size={20}
            className="mt-0.5 shrink-0 text-[var(--hub-ink-3)]"
            aria-hidden="true"
          />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-[var(--hub-ink)]">
              {t('audit.unavailableTitle')}
            </h2>
            <p className="text-sm text-[var(--hub-ink-2)]">{t('audit.unavailableDescription')}</p>
          </div>
        </div>
      </div>
    );
  }

  return <AuditView />;
};

const AuditView: React.FC = () => {
  const { t } = useTranslation();
  const { auth } = useAuth();
  const { capabilities } = useCapabilities();
  const { showToast } = useToast();
  const { auditRetentionDays } = useRuntimeSettings();
  const canExportAudit = Boolean(auth.user?.isAdmin) || canPerform('audit.export', capabilities);
  const canManageAudit = Boolean(auth.user?.isAdmin) || canPerform('audit.manage', capabilities);

  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [pagination, setPagination] = useState<AuditPagination | null>(null);
  const [limit, setLimit] = useState<number>(50);
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([undefined]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Draft filter inputs
  const [actorInput, setActorInput] = useState('');
  const [actionPrefixInput, setActionPrefixInput] = useState('');
  const [targetTypeInput, setTargetTypeInput] = useState<AuditTargetType | ''>('');
  const [targetIdInput, setTargetIdInput] = useState('');
  const [startDateInput, setStartDateInput] = useState('');
  const [endDateInput, setEndDateInput] = useState('');
  const [appliedFilter, setAppliedFilter] = useState<AuditEventFilter>({});

  // Detail modal
  const [selectedEvent, setSelectedEvent] = useState<AuditEvent | null>(null);

  // Cleanup modal
  const [showCleanupModal, setShowCleanupModal] = useState(false);
  const [cleanupDaysInput, setCleanupDaysInput] = useState('');
  const [cleaningUp, setCleaningUp] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<AuditExportFormat | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const latestRequestIdRef = useRef(0);
  const currentCursor = cursorStack[cursorStack.length - 1];

  const loadEvents = useCallback(async () => {
    const requestId = ++latestRequestIdRef.current;
    setIsLoading(true);
    setError(null);
    try {
      const response = await getAuditEvents(appliedFilter, limit, currentCursor);
      if (requestId !== latestRequestIdRef.current) return;
      if (!response?.success) {
        setEvents([]);
        setPagination(null);
        setError(response?.message || t('audit.fetchError'));
        return;
      }
      setEvents(Array.isArray(response.data) ? response.data : []);
      setPagination(response.pagination ?? null);
    } catch {
      if (requestId !== latestRequestIdRef.current) return;
      setEvents([]);
      setPagination(null);
      setError(t('audit.fetchError'));
    } finally {
      if (requestId === latestRequestIdRef.current) {
        setIsLoading(false);
      }
    }
  }, [appliedFilter, limit, currentCursor, refreshNonce, t]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (selectedEvent) {
        setSelectedEvent(null);
      } else if (showCleanupModal && !cleaningUp) {
        setShowCleanupModal(false);
      }
    };
    if (selectedEvent || showCleanupModal) {
      window.addEventListener('keydown', handleKeyDown);
      return () => window.removeEventListener('keydown', handleKeyDown);
    }
    return undefined;
  }, [selectedEvent, showCleanupModal, cleaningUp]);

  const handleApplyFilters = (event: React.FormEvent) => {
    event.preventDefault();
    const nextFilter: AuditEventFilter = {};
    if (actorInput.length > 0) nextFilter.actor = actorInput;
    if (actionPrefixInput.trim()) nextFilter.actionPrefix = actionPrefixInput.trim();
    if (targetTypeInput) nextFilter.targetType = targetTypeInput;
    if (targetIdInput.length > 0) nextFilter.targetId = targetIdInput;
    const startIso = toIsoOrUndefined(startDateInput);
    const endIso = toIsoOrUndefined(endDateInput);
    if (startIso) nextFilter.startDate = startIso;
    if (endIso) nextFilter.endDate = endIso;

    setAppliedFilter(nextFilter);
    setCursorStack([undefined]);
  };

  const handleResetFilters = () => {
    setActorInput('');
    setActionPrefixInput('');
    setTargetTypeInput('');
    setTargetIdInput('');
    setStartDateInput('');
    setEndDateInput('');
    setAppliedFilter({});
    setCursorStack([undefined]);
  };

  const handleLimitChange = (nextLimit: number) => {
    setLimit(nextLimit);
    setCursorStack([undefined]);
  };

  const handleNextPage = () => {
    if (!pagination?.hasMore || !pagination.nextCursor) return;
    const nextCursor = pagination.nextCursor;
    setCursorStack((prev) => [...prev, nextCursor]);
  };

  const handlePrevPage = () => {
    if (cursorStack.length <= 1) return;
    setCursorStack((prev) => prev.slice(0, -1));
  };

  const openCleanupModal = () => {
    setCleanupDaysInput('');
    setShowCleanupModal(true);
  };

  const handleExport = async (format: AuditExportFormat) => {
    setExportingFormat(format);
    try {
      const result = await exportAuditEvents(format, appliedFilter);
      const url = URL.createObjectURL(result.blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = result.filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        URL.revokeObjectURL(url);
      }

      if (result.truncated) {
        showToast(t('audit.exportTruncated', { count: result.count }), 'warning');
      } else {
        showToast(t('audit.exportSuccess', { count: result.count }), 'success');
      }
    } catch (err) {
      console.error('Failed to export audit events:', err);
      showToast(
        err instanceof Error && err.message ? err.message : t('audit.exportError'),
        'error',
      );
    } finally {
      setExportingFormat(null);
    }
  };

  const handleConfirmCleanup = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = cleanupDaysInput.trim();
    let parsedDays: number | undefined;
    if (trimmed !== '') {
      const numeric = Number(trimmed);
      if (!Number.isInteger(numeric) || numeric < 1 || numeric > 3650) {
        showToast(t('audit.cleanupDaysInvalid'), 'error');
        return;
      }
      parsedDays = numeric;
    }

    setCleaningUp(true);
    try {
      const result = await cleanupAuditEvents(parsedDays);
      if (result?.data?.skipped) {
        showToast(t('audit.cleanupSkipped'), 'warning');
        setShowCleanupModal(false);
        return;
      }
      if (!result?.success || !result.data) {
        showToast(result?.message || t('audit.cleanupError'), 'error');
        return;
      }
      showToast(
        t('audit.cleanupSuccess', {
          count: result.data.deletedCount,
          days: result.data.retentionDays,
        }),
        'success',
      );
      setShowCleanupModal(false);
      setCursorStack([undefined]);
      setRefreshNonce((prev) => prev + 1);
    } catch {
      showToast(t('audit.cleanupError'), 'error');
    } finally {
      setCleaningUp(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="hub-h1">{t('audit.title')}</h1>
          <p className="hub-sub">{t('audit.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canExportAudit && (
            <>
              <button
                type="button"
                onClick={() => void handleExport('csv')}
                disabled={exportingFormat !== null}
                className="hub-btn"
              >
                <Download size={14} aria-hidden="true" />
                {t('audit.exportCsv')}
              </button>
              <button
                type="button"
                onClick={() => void handleExport('jsonl')}
                disabled={exportingFormat !== null}
                className="hub-btn"
              >
                <Download size={14} aria-hidden="true" />
                {t('audit.exportJsonl')}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setRefreshNonce((prev) => prev + 1)}
            disabled={isLoading}
            className="hub-btn"
          >
            <RefreshCw size={14} className={isLoading ? 'animate-spin' : ''} aria-hidden="true" />
            {t('audit.refresh')}
          </button>
          {canManageAudit && (
            <button type="button" onClick={openCleanupModal} className="hub-btn danger">
              <Trash2 size={14} aria-hidden="true" />
              {t('audit.cleanup')}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          className="hub-card flex items-center justify-between gap-3 px-4 py-2.5 text-sm"
          style={{
            borderColor: 'oklch(0.85 0.1 25)',
            background: 'oklch(0.97 0.03 25)',
            color: 'oklch(0.4 0.18 25)',
          }}
        >
          <span className="truncate">{error}</span>
          <button
            type="button"
            className="hub-icon-btn sm"
            onClick={() => setError(null)}
            aria-label={t('common.close')}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Filters */}
      <form onSubmit={handleApplyFilters} className="hub-card p-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <label
              htmlFor="audit-filter-actor"
              className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
            >
              {t('audit.filters.actor')}
            </label>
            <input
              id="audit-filter-actor"
              type="text"
              value={actorInput}
              onChange={(e) => setActorInput(e.target.value)}
              placeholder={t('audit.filters.actorPlaceholder')}
              className="hub-input"
            />
          </div>

          <div>
            <label
              htmlFor="audit-filter-action"
              className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
            >
              {t('audit.filters.actionPrefix')}
            </label>
            <input
              id="audit-filter-action"
              type="text"
              list="audit-action-prefix-options"
              value={actionPrefixInput}
              onChange={(e) => setActionPrefixInput(e.target.value)}
              placeholder={t('audit.filters.actionPrefixPlaceholder')}
              className="hub-input hub-mono"
            />
            <datalist id="audit-action-prefix-options">
              {ACTION_PREFIX_SUGGESTIONS.map((prefix) => (
                <option key={prefix} value={prefix} />
              ))}
            </datalist>
          </div>

          <div>
            <label
              htmlFor="audit-filter-target-type"
              className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
            >
              {t('audit.filters.targetType')}
            </label>
            <Select
              id="audit-filter-target-type"
              value={targetTypeInput}
              onChange={(nextValue) => setTargetTypeInput(nextValue as AuditTargetType | '')}
              className="w-full"
              options={[
                { value: '', label: t('audit.filters.allTargets') },
                ...TARGET_TYPES.map((targetType) => ({
                  value: targetType,
                  label: t(`audit.targetTypes.${targetType}`),
                })),
              ]}
            />
          </div>

          <div>
            <label
              htmlFor="audit-filter-target-id"
              className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
            >
              {t('audit.filters.targetId')}
            </label>
            <input
              id="audit-filter-target-id"
              type="text"
              value={targetIdInput}
              onChange={(e) => setTargetIdInput(e.target.value)}
              placeholder={t('audit.filters.targetIdPlaceholder')}
              className="hub-input hub-mono"
            />
          </div>

          <div>
            <label
              htmlFor="audit-filter-start-date"
              className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
            >
              {t('audit.filters.startDate')}
            </label>
            <input
              id="audit-filter-start-date"
              type="datetime-local"
              value={startDateInput}
              onChange={(e) => setStartDateInput(e.target.value)}
              className="hub-input"
            />
          </div>

          <div>
            <label
              htmlFor="audit-filter-end-date"
              className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
            >
              {t('audit.filters.endDate')}
            </label>
            <input
              id="audit-filter-end-date"
              type="datetime-local"
              value={endDateInput}
              onChange={(e) => setEndDateInput(e.target.value)}
              className="hub-input"
            />
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--hub-line)]">
          <div className="flex items-center gap-2">
            <label htmlFor="audit-page-size" className="text-xs text-[var(--hub-ink-2)]">
              {t('audit.filters.pageSize')}
            </label>
            <Select
              id="audit-page-size"
              value={String(limit)}
              onChange={(nextValue) => handleLimitChange(Number(nextValue))}
              size="sm"
              className="w-24"
              options={PAGE_SIZE_OPTIONS.map((size) => ({
                value: String(size),
                label: String(size),
              }))}
            />
          </div>

          <div className="flex items-center gap-2">
            <button type="button" onClick={handleResetFilters} className="hub-btn">
              {t('audit.filters.reset')}
            </button>
            <button type="submit" disabled={isLoading} className="hub-btn primary">
              {t('audit.filters.apply')}
            </button>
          </div>
        </div>
      </form>

      {/* Events table */}
      <div className="hub-card overflow-hidden">
        {isLoading && events.length === 0 ? (
          <div className="p-10 text-center text-sm text-[var(--hub-ink-3)]">{t('app.loading')}</div>
        ) : events.length === 0 ? (
          <div className="p-10 text-center text-sm text-[var(--hub-ink-3)]">{t('audit.empty')}</div>
        ) : (
          <div className="@container">
            <table className="w-full table-fixed text-left text-sm">
              <thead>
                <tr className="border-b border-[var(--hub-line)] bg-[var(--hub-bg-2)] text-xs uppercase tracking-wider text-[var(--hub-ink-3)]">
                  <th className="w-[104px] @[640px]:w-[128px] px-3 py-2.5 font-medium">
                    {t('audit.columns.timestamp')}
                  </th>
                  <th className="px-3 py-2.5 font-medium">{t('audit.columns.actor')}</th>
                  <th className="w-[110px] @[640px]:w-[150px] px-3 py-2.5 font-medium">
                    {t('audit.columns.action')}
                  </th>
                  <th className="hidden @[760px]:table-cell px-3 py-2.5 font-medium">
                    {t('audit.columns.target')}
                  </th>
                  <th className="hidden @[1000px]:table-cell w-[190px] px-3 py-2.5 font-medium">
                    {t('audit.columns.changedFields')}
                  </th>
                  <th className="w-[52px] px-3 py-2.5 font-medium">
                    <span className="sr-only">{t('audit.columns.details')}</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--hub-line)]">
                {events.map((event) => {
                  const fields = event.changedFields ?? [];
                  const visibleFields = fields.slice(0, 3);
                  const hiddenCount = Math.max(0, fields.length - visibleFields.length);
                  const occurred = new Date(event.occurredAt);
                  const validTime = !Number.isNaN(occurred.getTime());

                  return (
                    <tr
                      key={event.id}
                      className="cursor-pointer transition-colors hover:bg-[var(--hub-surface-hover)]"
                      onClick={() => setSelectedEvent(event)}
                    >
                      <td
                        className="px-3 py-2.5 text-xs text-[var(--hub-ink-2)] hub-num"
                        title={formatTimestamp(event.occurredAt)}
                      >
                        {validTime ? (
                          <>
                            <div>{occurred.toLocaleTimeString()}</div>
                            <div className="text-[11px] text-[var(--hub-ink-3)]">
                              {occurred.toLocaleDateString()}
                            </div>
                          </>
                        ) : (
                          <span className="break-all">{event.occurredAt}</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="min-w-0 truncate font-medium text-[var(--hub-ink)]">
                            {event.actorUsername}
                          </span>
                          <span className="hub-tag shrink-0 text-[11px]">{event.actorVia}</span>
                        </div>
                        {event.actorKeyId && (
                          <div
                            className="mt-0.5 truncate text-[11px] text-[var(--hub-ink-3)] hub-mono"
                            title={`key:${event.actorKeyId}`}
                          >
                            key:{event.actorKeyId}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex flex-col items-start gap-1">
                          <span className="hub-tag hub-mono max-w-full text-xs">
                            <span className="truncate">{event.action}</span>
                          </span>
                          {event.outcome !== 'success' && (
                            <span
                              className="hub-tag hub-mono max-w-full text-[11px]"
                              style={{
                                borderColor: 'oklch(0.85 0.1 25)',
                                background: 'oklch(0.97 0.03 25)',
                                color: 'oklch(0.4 0.18 25)',
                              }}
                            >
                              <span className="truncate">{event.outcome}</span>
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="hidden @[760px]:table-cell px-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="shrink-0 text-xs text-[var(--hub-ink-3)]">
                            {event.targetType}
                          </span>
                          <span
                            className="min-w-0 truncate hub-mono text-xs text-[var(--hub-ink)]"
                            title={event.targetId}
                          >
                            {event.targetId}
                          </span>
                        </div>
                      </td>
                      <td className="hidden @[1000px]:table-cell px-3 py-2.5">
                        {fields.length === 0 ? (
                          <span className="text-xs text-[var(--hub-ink-3)]">-</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {visibleFields.map((field) => (
                              <span key={field} className="hub-tag hub-mono text-[11px]">
                                <span className="truncate">{field}</span>
                              </span>
                            ))}
                            {hiddenCount > 0 && (
                              <span className="hub-tag text-[11px]">+{hiddenCount}</span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedEvent(event);
                          }}
                          className="hub-icon-btn sm"
                          aria-label={t('audit.viewDetails')}
                          title={t('audit.viewDetails')}
                        >
                          <Eye size={13} aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Cursor pagination bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--hub-line)] px-4 py-3 text-xs text-[var(--hub-ink-2)]">
          <span>
            {t('audit.paginationSummary', {
              page: cursorStack.length,
              count: events.length,
            })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePrevPage}
              disabled={isLoading || cursorStack.length <= 1}
              className="hub-btn inline-flex items-center gap-1"
            >
              <ChevronLeft size={14} aria-hidden="true" />
              {t('audit.pagination.previous')}
            </button>
            <button
              type="button"
              onClick={handleNextPage}
              disabled={isLoading || !pagination?.hasMore || !pagination.nextCursor}
              className="hub-btn inline-flex items-center gap-1"
            >
              {t('audit.pagination.next')}
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      {/* Event detail modal */}
      {selectedEvent && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="audit-detail-modal-title"
          onClick={() => setSelectedEvent(null)}
        >
          <div
            className="hub-card max-h-[85vh] w-full max-w-2xl overflow-y-auto p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2
                  id="audit-detail-modal-title"
                  className="text-base font-semibold text-[var(--hub-ink)]"
                >
                  {t('audit.detailModal.title')}
                </h2>
                <p className="mt-0.5 text-xs text-[var(--hub-ink-3)] hub-mono">
                  #{selectedEvent.id} · {selectedEvent.action}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedEvent(null)}
                className="hub-icon-btn sm"
                aria-label={t('common.close')}
              >
                <X size={14} />
              </button>
            </div>

            <div className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <div className="text-xs text-[var(--hub-ink-3)]">
                  {t('audit.detailModal.occurredAt')}
                </div>
                <div className="mt-0.5 text-[var(--hub-ink)] hub-num">
                  {formatTimestamp(selectedEvent.occurredAt)}
                </div>
              </div>
              <div>
                <div className="text-xs text-[var(--hub-ink-3)]">
                  {t('audit.detailModal.outcome')}
                </div>
                <div className="mt-0.5">
                  <span className="hub-tag hub-mono text-xs">{selectedEvent.outcome}</span>
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-xs text-[var(--hub-ink-3)]">
                  {t('audit.detailModal.actor')}
                </div>
                <div className="mt-0.5 break-all text-[var(--hub-ink)]">
                  {selectedEvent.actorUsername}{' '}
                  <span className="hub-tag text-[11px]">{selectedEvent.actorVia}</span>
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-xs text-[var(--hub-ink-3)]">
                  {t('audit.detailModal.actorKeyId')}
                </div>
                <div className="mt-0.5 break-all text-[var(--hub-ink)] hub-mono">
                  {selectedEvent.actorKeyId || '-'}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-xs text-[var(--hub-ink-3)]">
                  {t('audit.detailModal.target')}
                </div>
                <div className="mt-0.5 break-all text-[var(--hub-ink)] hub-mono">
                  {selectedEvent.targetType}: {selectedEvent.targetId}
                </div>
              </div>
              <div>
                <div className="text-xs text-[var(--hub-ink-3)]">{t('audit.detailModal.ip')}</div>
                <div className="mt-0.5 text-[var(--hub-ink)] hub-mono">
                  {selectedEvent.ip || '-'}
                </div>
              </div>
              <div className="sm:col-span-2">
                <div className="text-xs text-[var(--hub-ink-3)]">
                  {t('audit.detailModal.requestId')}
                </div>
                <div className="mt-0.5 break-all text-xs text-[var(--hub-ink)] hub-mono">
                  {selectedEvent.requestId || '-'}
                </div>
              </div>
            </div>

            <div className="mt-4">
              <div className="mb-1 text-xs text-[var(--hub-ink-3)]">
                {t('audit.detailModal.changedFields')}
              </div>
              {selectedEvent.changedFields && selectedEvent.changedFields.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {selectedEvent.changedFields.map((field) => (
                    <span key={field} className="hub-tag hub-mono text-xs">
                      {field}
                    </span>
                  ))}
                </div>
              ) : (
                <span className="text-xs text-[var(--hub-ink-3)]">-</span>
              )}
            </div>

            <div className="mt-4">
              <div className="mb-1 text-xs text-[var(--hub-ink-3)]">
                {t('audit.detailModal.metadata')}
              </div>
              {selectedEvent.detail && Object.keys(selectedEvent.detail).length > 0 ? (
                <pre className="max-h-64 overflow-x-auto rounded border border-[var(--hub-line)] bg-[var(--hub-bg-2)] p-3 text-xs text-[var(--hub-ink)] hub-mono">
                  {JSON.stringify(selectedEvent.detail, null, 2)}
                </pre>
              ) : (
                <span className="text-xs text-[var(--hub-ink-3)]">-</span>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Cleanup confirmation modal */}
      {canManageAudit && showCleanupModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="audit-cleanup-modal-title"
          onClick={() => {
            if (!cleaningUp) setShowCleanupModal(false);
          }}
        >
          <form
            onSubmit={handleConfirmCleanup}
            className="hub-card w-full max-w-md space-y-4 p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h2
                id="audit-cleanup-modal-title"
                className="text-base font-semibold text-[var(--hub-ink)]"
              >
                {t('audit.cleanupModal.title')}
              </h2>
              <button
                type="button"
                disabled={cleaningUp}
                onClick={() => setShowCleanupModal(false)}
                className="hub-icon-btn sm"
                aria-label={t('common.close')}
              >
                <X size={14} />
              </button>
            </div>

            <p className="text-sm text-[var(--hub-ink-2)]">
              {t('audit.cleanupModal.description', { days: auditRetentionDays })}
            </p>

            <div>
              <label
                htmlFor="audit-cleanup-days"
                className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
              >
                {t('audit.cleanupModal.daysLabel')}
              </label>
              <input
                id="audit-cleanup-days"
                type="number"
                min={1}
                max={3650}
                step={1}
                value={cleanupDaysInput}
                onChange={(e) => setCleanupDaysInput(e.target.value)}
                disabled={cleaningUp}
                placeholder={t('audit.cleanupModal.daysPlaceholder', { days: auditRetentionDays })}
                className="hub-input hub-num"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={cleaningUp}
                onClick={() => setShowCleanupModal(false)}
                className="hub-btn"
              >
                {t('common.cancel')}
              </button>
              <button type="submit" disabled={cleaningUp} className="hub-btn danger">
                {cleaningUp ? t('audit.cleanupModal.running') : t('audit.cleanupModal.confirm')}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

export default AuditPage;
