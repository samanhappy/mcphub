import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Copy,
  Edit,
  Key,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { Switch } from '@/components/ui/ToggleGroup';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { Select } from '@/components/ui/Select';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import ResetBearerKeyDialog from '@/components/ResetBearerKeyDialog';
import { useToast } from '@/contexts/ToastContext';
import { useRuntimeSettings, useSettingsActions } from '@/hooks/useSettingsData';
import { useSettingsDraft } from '@/hooks/useSettingsDraft';
import { getRuntimeConfig } from '@/utils/runtime';
import { apiGet } from '@/utils/fetchInterceptor';
import { copyText } from '@/utils/clipboard';
import {
  filterBearerKeysByScopeFilter,
  getBearerKeyScopeFilterOptions,
  type BearerKeyScopeFilterValue,
} from '@/utils/bearerKeyScopeFilter';
import {
  BEARER_KEY_MAX_EXPIRES_IN_DAYS,
  BEARER_KEY_MIN_EXPIRES_IN_DAYS,
  formatBearerKeyLastUsed,
  getBearerKeyExpiryState,
  sortBearerKeys,
  validateExpiresInDaysInput,
  type BearerKeySortField,
  type SortDirection,
} from '@/utils/bearerKeyExpiry';
import type { BearerKey, BearerKeyWritePayload, Group, Server, User } from '@/types';
import {
  SettingsAlert,
  SettingsCard,
  SettingsRow,
  SettingsSaveBar,
  SettingsStatusBadge,
  SettingsToggleRow,
  settingsInputClass,
} from './SettingsPrimitives';

const usePersonalServerOptions = (owner: string | undefined, selection = '') => {
  const [result, setResult] = useState<{
    owner: string;
    options: { value: string; label: string }[];
  }>();
  useEffect(() => {
    if (owner === undefined) return;
    const controller = new AbortController();
    const query = owner ? `?owner=${encodeURIComponent(owner)}` : '';
    void apiGet<{ data?: { id: string; name: string }[] }>(`/auth/keys/server-options${query}`, {
      signal: controller.signal,
    }).then(({ data }) => {
      if (!controller.signal.aborted) {
        setResult({
          owner,
          options: (data ?? []).map(({ id, name }) => ({ value: id, label: name })),
        });
      }
    });
    return () => controller.abort();
  }, [owner, selection]);
  return result && result.owner === owner ? result.options : [];
};

const parseCommaSeparated = (value: string): string[] | undefined => {
  const parts = value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return parts.length > 0 ? parts : undefined;
};

type EditExpiryMode = 'keep' | 'set' | 'clear';
type CreateExpiryPreset = 'none' | '7' | '30' | '90' | '365' | 'custom';

interface BearerKeyRowProps {
  keyData: BearerKey;
  now: Date;
  busy: boolean;
  availableServers: { value: string; label: string }[];
  ownServerOptions: { value: string; label: string }[];
  personalServerLabels: ReadonlyMap<string, string>;
  availableGroups: { value: string; label: string }[];
  isAdmin: boolean;
  onSave: (
    id: string,
    payload: {
      name: string;
      enabled: boolean;
      accessType: 'all' | 'groups' | 'servers' | 'custom' | 'exclude';
      allowedGroups: string;
      allowedServers: string;
      excludedGroups: string;
      excludedServers: string;
      expiresInDays?: number | null;
    },
  ) => Promise<boolean>;
  onRequestDelete: (key: BearerKey) => void;
  onReset: (key: BearerKey) => void;
  onEditingChange: (id: string, editing: boolean) => void;
}

const BearerKeyRow: React.FC<BearerKeyRowProps> = ({
  keyData,
  now,
  busy,
  availableServers,
  ownServerOptions,
  personalServerLabels,
  availableGroups,
  isAdmin,
  onSave,
  onRequestDelete,
  onReset,
  onEditingChange,
}) => {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [isEditing, setIsEditing] = useState(false);
  const [name, setName] = useState(keyData.name);
  const [enabled, setEnabled] = useState<boolean>(keyData.enabled);
  const [accessType, setAccessType] = useState<'all' | 'groups' | 'servers' | 'custom' | 'exclude'>(
    keyData.accessType || 'all',
  );
  const [selectedGroups, setSelectedGroups] = useState<string[]>(keyData.allowedGroups || []);
  const [selectedServers, setSelectedServers] = useState<string[]>(keyData.allowedServers || []);
  const [excludedGroups, setExcludedGroups] = useState<string[]>(keyData.excludedGroups || []);
  const [excludedServers, setExcludedServers] = useState<string[]>(keyData.excludedServers || []);
  const [expiryMode, setExpiryMode] = useState<EditExpiryMode>('keep');
  const [expiryDaysInput, setExpiryDaysInput] = useState<string>('30');
  const [saving, setSaving] = useState(false);

  const expiryState = useMemo(() => getBearerKeyExpiryState(keyData, now), [keyData, now]);
  const lastUsedDisplay = useMemo(
    () => formatBearerKeyLastUsed(keyData.lastUsedAt, t, i18n.language, now),
    [keyData.lastUsedAt, t, i18n.language, now],
  );

  useEffect(() => {
    onEditingChange(keyData.id, isEditing);
    return () => onEditingChange(keyData.id, false);
  }, [keyData.id, isEditing, onEditingChange]);

  useEffect(() => {
    if (!isEditing) {
      setName(keyData.name);
      setEnabled(keyData.enabled);
      setAccessType(keyData.accessType || 'all');
      setSelectedGroups(keyData.allowedGroups || []);
      setSelectedServers(keyData.allowedServers || []);
      setExcludedGroups(keyData.excludedGroups || []);
      setExcludedServers(keyData.excludedServers || []);
      setExpiryMode('keep');
      setExpiryDaysInput('30');
    }
  }, [keyData, isEditing]);

  const isSystemKey = (keyData.kind ?? 'system') === 'system';
  const ownerServerOptions = usePersonalServerOptions(
    isAdmin && !isSystemKey && isEditing && accessType === 'servers' ? keyData.owner : undefined,
  );
  const personalServerOptions = isAdmin ? ownerServerOptions : ownServerOptions;

  const handleSave = async () => {
    if (accessType === 'groups' && selectedGroups.length === 0) {
      showToast(t('settings.selectAtLeastOneGroup') || 'Please select at least one group', 'error');
      return;
    }
    if (accessType === 'servers' && selectedServers.length === 0) {
      showToast(
        t('settings.selectAtLeastOneServer') || 'Please select at least one server',
        'error',
      );
      return;
    }
    if (
      isSystemKey &&
      accessType === 'custom' &&
      selectedGroups.length === 0 &&
      selectedServers.length === 0
    ) {
      showToast(
        t('settings.selectAtLeastOneGroupOrServer') || 'Please select at least one group or server',
        'error',
      );
      return;
    }
    if (
      isSystemKey &&
      accessType === 'exclude' &&
      excludedGroups.length === 0 &&
      excludedServers.length === 0
    ) {
      showToast(
        t('settings.selectAtLeastOneExcludedGroupOrServer') ||
          'Please select at least one group or server to exclude',
        'error',
      );
      return;
    }

    let expiresInDays: number | null | undefined = undefined;
    if (expiryMode === 'clear') {
      expiresInDays = null;
    } else if (expiryMode === 'set') {
      const parsedDays = validateExpiresInDaysInput(expiryDaysInput);
      if (parsedDays === null || Number.isNaN(parsedDays)) {
        showToast(
          t('settings.bearerKeyInvalidExpiresInDays') ||
            'Expiration must be a whole number of days between 1 and 3650.',
          'error',
        );
        return;
      }
      expiresInDays = parsedDays;
    }

    setSaving(true);
    try {
      const savedServerIds = keyData.allowedServers ?? [];
      const serverSelectionUnchanged =
        !isSystemKey &&
        keyData.accessType === 'servers' &&
        accessType === 'servers' &&
        selectedServers.length === savedServerIds.length &&
        selectedServers.every((id) => savedServerIds.includes(id));
      const saved = await onSave(keyData.id, {
        name,
        enabled,
        accessType,
        allowedGroups: selectedGroups.join(', '),
        allowedServers: serverSelectionUnchanged ? '' : selectedServers.join(', '),
        excludedGroups: excludedGroups.join(', '),
        excludedServers: excludedServers.join(', '),
        ...(expiresInDays !== undefined ? { expiresInDays } : {}),
      });
      if (saved) setIsEditing(false);
    } finally {
      setSaving(false);
    }
  };

  const isGroupsMode = accessType === 'groups' || (accessType === 'all' && !isSystemKey);
  const isCustomMode = accessType === 'custom';
  const isExcludeMode = accessType === 'exclude';

  const formatAccessTypeDisplay = (key: BearerKey): string => {
    if ((key.kind ?? 'system') === 'user' && key.accessType === 'all') {
      return `${t('settings.bearerKeyAccessUserVisibility') || 'User visibility'}${key.owner ? ` · ${key.owner}` : ''}`;
    }
    if (key.accessType === 'all') {
      return t('settings.bearerKeyAccessAll') || 'All Resources';
    }
    if (key.accessType === 'groups') {
      return `${t('settings.bearerKeyAccessGroups') || 'Groups'}: ${(key.allowedGroups ?? [])
        .map((id) => availableGroups.find((group) => group.value === id)?.label ?? id)
        .join(', ')}`;
    }
    if (key.accessType === 'servers') {
      const labels = (key.allowedServers ?? []).map((reference) =>
        isSystemKey ? reference : (personalServerLabels.get(reference) ?? reference),
      );
      return `${t('settings.bearerKeyAccessServers') || 'Servers'}: ${labels.join(', ')}`;
    }
    if (key.accessType === 'custom') {
      const parts: string[] = [];
      if (key.allowedGroups && key.allowedGroups.length > 0) {
        parts.push(`${t('settings.bearerKeyAccessGroups') || 'Groups'}: ${key.allowedGroups}`);
      }
      if (key.allowedServers && key.allowedServers.length > 0) {
        parts.push(`${t('settings.bearerKeyAccessServers') || 'Servers'}: ${key.allowedServers}`);
      }
      return `${t('settings.bearerKeyAccessCustom') || 'Custom'}: ${parts.join('; ')}`;
    }
    if (key.accessType === 'exclude') {
      const parts: string[] = [];
      if (key.excludedGroups && key.excludedGroups.length > 0) {
        parts.push(
          `${t('settings.bearerKeyExcludedGroups') || 'Excluded groups'}: ${key.excludedGroups}`,
        );
      }
      if (key.excludedServers && key.excludedServers.length > 0) {
        parts.push(
          `${t('settings.bearerKeyExcludedServers') || 'Excluded servers'}: ${key.excludedServers}`,
        );
      }
      return `${t('settings.bearerKeyAccessExclude') || 'All except'}: ${parts.join('; ')}`;
    }
    return '';
  };

  const expiryLabel = useMemo(() => {
    if (expiryState.expired) {
      return t('settings.bearerKeyExpired') || 'Expired';
    }
    if (expiryState.daysRemaining === null) {
      return t('settings.bearerKeyExpirationNever') || 'Never expires';
    }
    if (expiryState.daysRemaining === 1) {
      return t('settings.bearerKeyExpiresInOneDay') || 'Expires in 1 day';
    }
    return (
      t('settings.bearerKeyExpiresInDays', { count: expiryState.daysRemaining }) ||
      `Expires in ${expiryState.daysRemaining}d`
    );
  }, [expiryState.daysRemaining, expiryState.expired, t]);

  const expiryTooltip = keyData.expiresAt
    ? new Date(keyData.expiresAt).toLocaleString(i18n.language)
    : undefined;
  const lastUsedTooltip = keyData.lastUsedAt
    ? new Date(keyData.lastUsedAt).toLocaleString(i18n.language)
    : undefined;

  return (
    <>
      <tr className="transition-colors hover:bg-[var(--hub-surface-hover)]">
        <td
          className="truncate px-3 py-3 text-[13px] font-medium text-[var(--hub-ink)]"
          title={keyData.name}
        >
          {keyData.name}
        </td>
        <td
          className="hidden @[1000px]:table-cell truncate px-3 py-3 font-mono text-xs text-[var(--hub-ink-2)]"
          title={keyData.token}
        >
          {keyData.token}
        </td>
        <td className="px-3 py-3 text-xs" title={expiryTooltip}>
          <div className="flex flex-col items-start gap-1">
            {expiryState.expired ? (
              <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-[var(--hub-err-soft,rgba(239,68,68,0.12))] px-2 py-0.5 text-[11px] font-medium text-[var(--hub-err)]">
                <AlertTriangle size={11} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{t('settings.bearerKeyExpired') || 'Expired'}</span>
              </span>
            ) : expiryState.expiringSoon ? (
              <>
                <SettingsStatusBadge active={keyData.enabled} />
                <span className="inline-flex max-w-full items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                  <AlertTriangle size={11} aria-hidden="true" className="shrink-0" />
                  <span className="truncate">{expiryLabel}</span>
                </span>
              </>
            ) : (
              <>
                <SettingsStatusBadge active={keyData.enabled} />
                <span className="max-w-full truncate text-[11px] text-[var(--hub-ink-3)]">
                  {expiryLabel}
                </span>
              </>
            )}
          </div>
        </td>
        <td
          className="hidden @[900px]:table-cell truncate px-3 py-3 text-xs text-[var(--hub-ink-2)]"
          title={lastUsedTooltip}
        >
          {lastUsedDisplay}
        </td>
        <td
          className="hidden @[640px]:table-cell truncate px-3 py-3 text-xs text-[var(--hub-ink-2)]"
          title={formatAccessTypeDisplay(keyData)}
        >
          {formatAccessTypeDisplay(keyData)}
        </td>
        <td className="px-2 py-3 text-right">
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => setIsEditing((editing) => !editing)}
              disabled={busy || saving}
              aria-expanded={isEditing}
              aria-label={t(isEditing ? 'common.cancel' : 'server.edit')}
              className="hub-icon-btn sm"
              title={t(isEditing ? 'common.cancel' : 'server.edit')}
            >
              {isEditing ? <X size={14} /> : <Edit size={14} />}
            </button>
            <button
              type="button"
              onClick={() => onReset(keyData)}
              disabled={busy || saving}
              className="hub-icon-btn sm"
              title={t('settings.resetBearerKey')}
              aria-label={t('settings.resetBearerKey')}
            >
              <RefreshCw size={14} />
            </button>
            <button
              type="button"
              onClick={() => onRequestDelete(keyData)}
              disabled={busy || saving}
              className="hub-icon-btn sm danger"
              title={t('common.delete') || 'Delete'}
              aria-label={t('common.delete') || 'Delete'}
            >
              <Trash2 size={14} />
            </button>
          </div>
        </td>
      </tr>

      {isEditing && (
        <tr>
          <td colSpan={6} className="border-b border-[var(--hub-line)] bg-[var(--hub-bg-2)] p-4">
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
                <div className="md:col-span-4">
                  <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                    {t('settings.bearerKeyName') || 'Name'}
                  </label>
                  <input
                    type="text"
                    className={settingsInputClass}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={busy || saving}
                  />
                </div>
                <div className="md:col-span-8">
                  <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                    {t('settings.bearerKeyToken') || 'Token'}
                  </label>
                  <div className="hub-mono flex h-8 items-center rounded-[7px] border border-[var(--hub-line)] bg-[var(--hub-surface)] px-2.5 text-xs text-[var(--hub-ink-3)]">
                    {keyData.token}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-end gap-4">
                <div className="w-40">
                  <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                    {t('settings.bearerKeyEnabled') || 'Status'}
                  </label>
                  <div className="flex h-8 items-center justify-between rounded-[7px] border border-[var(--hub-line)] bg-[var(--hub-surface)] px-2.5">
                    <span className="text-xs text-[var(--hub-ink-2)]">
                      {enabled ? t('common.active') : t('common.inactive')}
                    </span>
                    <Switch
                      size="compact"
                      disabled={busy || saving}
                      checked={enabled}
                      onCheckedChange={(checked) => setEnabled(checked)}
                    />
                  </div>
                </div>

                <div className="w-48">
                  <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                    {t('settings.bearerKeyExpiration') || 'Expiration'}
                  </label>
                  <Select
                    className="w-full"
                    value={expiryMode}
                    onChange={(nextValue) => setExpiryMode(nextValue as EditExpiryMode)}
                    disabled={busy || saving}
                    options={[
                      {
                        value: 'keep',
                        label: `${t('settings.bearerKeyExpirationKeep') || 'Keep current'} (${expiryLabel})`,
                      },
                      {
                        value: 'set',
                        label: t('settings.bearerKeyExpirationSet') || 'Set expiration',
                      },
                      ...(keyData.expiresAt
                        ? [
                            {
                              value: 'clear',
                              label: t('settings.bearerKeyExpirationClear') || 'Clear expiration',
                            },
                          ]
                        : []),
                    ]}
                  />
                </div>

                {expiryMode === 'set' && (
                  <div className="w-32">
                    <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                      {t('settings.bearerKeyExpirationDaysLabel') || 'Days (1-3650)'}
                    </label>
                    <input
                      type="number"
                      min={BEARER_KEY_MIN_EXPIRES_IN_DAYS}
                      max={BEARER_KEY_MAX_EXPIRES_IN_DAYS}
                      step={1}
                      className={settingsInputClass}
                      value={expiryDaysInput}
                      onChange={(e) => setExpiryDaysInput(e.target.value)}
                      disabled={busy || saving}
                    />
                  </div>
                )}

                <div className="w-52">
                  <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                    {t('settings.bearerKeyAccessType') || 'Access scope'}
                  </label>
                  <Select
                    className="w-full"
                    value={accessType}
                    onChange={(nextValue) =>
                      setAccessType(
                        nextValue as 'all' | 'groups' | 'servers' | 'custom' | 'exclude',
                      )
                    }
                    disabled={busy || saving}
                    options={[
                      {
                        value: 'all',
                        label: t(
                          isSystemKey
                            ? 'settings.bearerKeyAccessAll'
                            : 'settings.bearerKeyAccessUserVisibility',
                        ),
                      },
                      {
                        value: 'groups',
                        label: t('settings.bearerKeyAccessGroups') || 'Specific Groups',
                      },
                      {
                        value: 'servers',
                        label: t('settings.bearerKeyAccessServers') || 'Specific Servers',
                      },
                      ...(isSystemKey
                        ? [
                            {
                              value: 'custom',
                              label:
                                t('settings.bearerKeyAccessCustom') || 'Custom (Groups & Servers)',
                            },
                            {
                              value: 'exclude',
                              label:
                                t('settings.bearerKeyAccessExclude') ||
                                'All except selected groups/servers',
                            },
                          ]
                        : []),
                    ]}
                  />
                </div>

                {(!isSystemKey || accessType === 'servers') && (
                  <p className="w-full text-xs text-[var(--hub-ink-3)]">
                    {t(
                      isSystemKey
                        ? 'settings.bearerKeySystemServerScopeHint'
                        : accessType === 'servers'
                          ? 'settings.bearerKeyPersonalServerScopeHint'
                          : 'settings.bearerKeyPersonalScopeHint',
                    )}
                  </p>
                )}

                {!isCustomMode && !isExcludeMode && (
                  <div className="min-w-[200px] flex-1">
                    <label
                      className={`mb-1 block text-xs font-medium ${accessType === 'all' ? 'text-[var(--hub-ink-3)]' : 'text-[var(--hub-ink-2)]'}`}
                    >
                      {isGroupsMode
                        ? t('settings.bearerKeyAllowedGroups') || 'Allowed groups'
                        : t('settings.bearerKeyAllowedServers') || 'Allowed servers'}
                    </label>
                    <MultiSelect
                      options={
                        isGroupsMode
                          ? availableGroups
                          : isSystemKey
                            ? availableServers
                            : personalServerOptions
                      }
                      selected={isGroupsMode ? selectedGroups : selectedServers}
                      onChange={isGroupsMode ? setSelectedGroups : setSelectedServers}
                      placeholder={
                        isGroupsMode
                          ? t('settings.selectGroups') || 'Select groups...'
                          : t('settings.selectServers') || 'Select servers...'
                      }
                      disabled={busy || saving || accessType === 'all'}
                    />
                  </div>
                )}

                {isAdmin && isSystemKey && isCustomMode && (
                  <>
                    <div className="min-w-[200px] flex-1">
                      <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                        {t('settings.bearerKeyAllowedGroups') || 'Allowed groups'}
                      </label>
                      <MultiSelect
                        options={availableGroups}
                        selected={selectedGroups}
                        onChange={setSelectedGroups}
                        placeholder={t('settings.selectGroups') || 'Select groups...'}
                        disabled={busy || saving}
                      />
                    </div>
                    <div className="min-w-[200px] flex-1">
                      <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                        {t('settings.bearerKeyAllowedServers') || 'Allowed servers'}
                      </label>
                      <MultiSelect
                        options={availableServers}
                        selected={selectedServers}
                        onChange={setSelectedServers}
                        placeholder={t('settings.selectServers') || 'Select servers...'}
                        disabled={busy || saving}
                      />
                    </div>
                  </>
                )}

                {isAdmin && isSystemKey && isExcludeMode && (
                  <>
                    <div className="min-w-[200px] flex-1">
                      <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                        {t('settings.bearerKeyExcludedGroups') || 'Excluded groups'}
                      </label>
                      <MultiSelect
                        options={availableGroups}
                        selected={excludedGroups}
                        onChange={setExcludedGroups}
                        placeholder={t('settings.selectGroups') || 'Select groups...'}
                        disabled={busy || saving}
                      />
                    </div>
                    <div className="min-w-[200px] flex-1">
                      <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                        {t('settings.bearerKeyExcludedServers') || 'Excluded servers'}
                      </label>
                      <MultiSelect
                        options={availableServers}
                        selected={excludedServers}
                        onChange={setExcludedServers}
                        placeholder={t('settings.selectServers') || 'Select servers...'}
                        disabled={busy || saving}
                      />
                    </div>
                  </>
                )}

                <div className="ml-auto flex items-center gap-2">
                  <button type="button" onClick={() => setIsEditing(false)} className="hub-btn">
                    {t('common.cancel') || 'Cancel'}
                  </button>
                  <button
                    type="button"
                    onClick={handleSave}
                    disabled={busy || saving}
                    className="hub-btn primary"
                  >
                    {saving ? t('common.saving') || 'Saving...' : t('common.save') || 'Save'}
                  </button>
                </div>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
};

interface BearerKeysSectionProps {
  isAdmin: boolean;
  users: User[];
  servers: Server[];
  groups: Group[];
  highlightedSection?: string | null;
  onDirtyChange?: (sectionId: string, dirty: boolean) => void;
}

export const BearerKeysSection: React.FC<BearerKeysSectionProps> = ({
  isAdmin,
  users,
  servers,
  groups,
  highlightedSection,
  onDirtyChange,
}) => {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { routingConfig, initialLoading } = useRuntimeSettings();
  const {
    bearerKeys,
    isSectionSaving,
    updateRoutingConfig,
    createBearerKey,
    updateBearerKey,
    deleteBearerKey,
    refreshBearerKeys,
  } = useSettingsActions();

  const [showAddBearerKeyForm, setShowAddBearerKeyForm] = useState(false);
  const [editingKeyIds, setEditingKeyIds] = useState<Set<string>>(() => new Set());
  const [keyToReset, setKeyToReset] = useState<BearerKey | null>(null);
  const [keyToDelete, setKeyToDelete] = useState<BearerKey | null>(null);
  const [createdBearerToken, setCreatedBearerToken] = useState('');
  const [copiedNewToken, setCopiedNewToken] = useState(false);
  const [bearerKeyScopeFilter, setBearerKeyScopeFilter] =
    useState<BearerKeyScopeFilterValue>('all');
  const [sortBy, setSortBy] = useState<BearerKeySortField>('none');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [now, setNow] = useState<Date>(() => new Date());

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(new Date());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const [newBearerKey, setNewBearerKey] = useState<{
    name: string;
    enabled: boolean;
    kind: 'system' | 'user';
    owner: string;
    accessType: 'all' | 'groups' | 'servers' | 'custom' | 'exclude';
    expiryPreset: CreateExpiryPreset;
    customExpiryDays: string;
  }>({
    name: '',
    enabled: true,
    kind: 'system',
    owner: '',
    accessType: 'all',
    expiryPreset: 'none',
    customExpiryDays: '30',
  });
  const [newSelectedGroups, setNewSelectedGroups] = useState<string[]>([]);
  const [newSelectedServers, setNewSelectedServers] = useState<string[]>([]);
  const [newSelectedExcludedGroups, setNewSelectedExcludedGroups] = useState<string[]>([]);
  const [newSelectedExcludedServers, setNewSelectedExcludedServers] = useState<string[]>([]);

  const remoteHeader = useMemo(
    () => ({ bearerAuthHeaderName: routingConfig.bearerAuthHeaderName }),
    [routingConfig.bearerAuthHeaderName],
  );
  const headerDraft = useSettingsDraft(remoteHeader);

  const handleRowEditingChange = useCallback((id: string, editing: boolean) => {
    setEditingKeyIds((prev) => {
      const has = prev.has(id);
      if (has === editing) return prev;
      const next = new Set(prev);
      if (editing) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const hasNewKeyDraft =
    showAddBearerKeyForm &&
    (newBearerKey.name.trim().length > 0 ||
      newBearerKey.owner.length > 0 ||
      newBearerKey.kind !== 'system' ||
      newBearerKey.accessType !== 'all' ||
      newBearerKey.expiryPreset !== 'none' ||
      !newBearerKey.enabled ||
      newSelectedGroups.length > 0 ||
      newSelectedServers.length > 0 ||
      newSelectedExcludedGroups.length > 0 ||
      newSelectedExcludedServers.length > 0);

  const sectionDirty = headerDraft.dirty || editingKeyIds.size > 0 || hasNewKeyDraft;

  useEffect(() => {
    onDirtyChange?.('bearer-keys', sectionDirty);
    return () => onDirtyChange?.('bearer-keys', false);
  }, [sectionDirty, onDirtyChange]);

  const bearerKeyScopeFilterOptions = useMemo(
    () => getBearerKeyScopeFilterOptions(t, bearerKeys, users),
    [t, bearerKeys, users],
  );

  const filteredBearerKeys = useMemo(
    () =>
      sortBearerKeys(
        filterBearerKeysByScopeFilter(bearerKeys, bearerKeyScopeFilter),
        sortBy,
        sortDirection,
        now,
      ),
    [bearerKeys, bearerKeyScopeFilter, sortBy, sortDirection, now],
  );

  const expiringOrExpiredCount = useMemo(
    () =>
      bearerKeys.filter((key) => {
        const state = getBearerKeyExpiryState(key, now);
        return state.expired || state.expiringSoon;
      }).length,
    [bearerKeys, now],
  );

  const handleToggleSort = (field: Exclude<BearerKeySortField, 'none'>) => {
    if (sortBy === field) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(field);
      setSortDirection(field === 'lastUsed' ? 'desc' : 'asc');
    }
  };

  useEffect(() => {
    if (!bearerKeyScopeFilterOptions.some((option) => option.value === bearerKeyScopeFilter)) {
      setBearerKeyScopeFilter('all');
    }
  }, [bearerKeyScopeFilter, bearerKeyScopeFilterOptions]);

  useEffect(() => {
    if (newBearerKey.accessType !== 'groups' && newBearerKey.accessType !== 'custom') {
      setNewSelectedGroups([]);
    }
    if (newBearerKey.accessType !== 'servers' && newBearerKey.accessType !== 'custom') {
      setNewSelectedServers([]);
    }
  }, [newBearerKey.accessType]);

  const availableServers = useMemo(
    () => servers.map((server) => ({ value: server.name, label: server.name })),
    [servers],
  );
  const personalGroupOptions = useMemo(
    () => groups.map((group) => ({ value: group.id, label: group.name })),
    [groups],
  );
  const availableGroups = useMemo(
    () => groups.map((group) => ({ value: group.name, label: group.name })),
    [groups],
  );

  const usesDefaultBearerHeader =
    !routingConfig.bearerAuthHeaderName.trim() ||
    routingConfig.bearerAuthHeaderName.trim().toLowerCase() === 'authorization';

  const newIsPersonal = !isAdmin || newBearerKey.kind === 'user';
  const newUsesGroupSelector =
    newBearerKey.accessType === 'groups' || (newBearerKey.accessType === 'all' && newIsPersonal);
  const creatingPersonalServerKey =
    showAddBearerKeyForm && newIsPersonal && newBearerKey.accessType === 'servers';
  const ownServerOptions = usePersonalServerOptions(
    !isAdmin &&
      (creatingPersonalServerKey || bearerKeys.some((key) => key.accessType === 'servers'))
      ? ''
      : undefined,
    bearerKeys.flatMap((key) => key.allowedServers ?? []).join(','),
  );
  const newOwnerServerOptions = usePersonalServerOptions(
    isAdmin && creatingPersonalServerKey ? newBearerKey.owner || undefined : undefined,
  );
  const newPersonalServerOptions = isAdmin ? newOwnerServerOptions : ownServerOptions;
  const personalServerLabels = useMemo(() => {
    const labels = new Map(ownServerOptions.map(({ value, label }) => [value, label]));
    for (const server of servers) {
      if (server.config?.id) labels.set(server.config.id, server.name);
    }
    return labels;
  }, [ownServerOptions, servers]);

  const savingRouting = isSectionSaving('routing');
  const savingKeys = isSectionSaving('bearerKeys');
  const routingBusy = initialLoading || savingRouting;
  const keysBusy = initialLoading || savingKeys;

  const handleSaveHeaderName = async () => {
    const ok = await updateRoutingConfig(
      'bearerAuthHeaderName',
      headerDraft.values.bearerAuthHeaderName,
    );
    if (ok) {
      headerDraft.discard();
    }
  };

  const handleCreateBearerKey = async () => {
    if (!newBearerKey.name.trim()) {
      showToast(t('settings.bearerKeyNameRequired') || 'Name is required', 'error');
      return;
    }
    if (isAdmin && newBearerKey.kind === 'user' && !newBearerKey.owner) {
      showToast(t('settings.bearerKeyOwnerRequired') || 'Owner is required', 'error');
      return;
    }
    if (newBearerKey.accessType === 'groups' && newSelectedGroups.length === 0) {
      showToast(t('settings.selectAtLeastOneGroup') || 'Please select at least one group', 'error');
      return;
    }
    if (newBearerKey.accessType === 'servers' && newSelectedServers.length === 0) {
      showToast(
        t('settings.selectAtLeastOneServer') || 'Please select at least one server',
        'error',
      );
      return;
    }
    if (
      newBearerKey.kind === 'system' &&
      newBearerKey.accessType === 'custom' &&
      newSelectedGroups.length === 0 &&
      newSelectedServers.length === 0
    ) {
      showToast(
        t('settings.selectAtLeastOneGroupOrServer') || 'Please select at least one group or server',
        'error',
      );
      return;
    }
    if (
      newBearerKey.kind === 'system' &&
      newBearerKey.accessType === 'exclude' &&
      newSelectedExcludedGroups.length === 0 &&
      newSelectedExcludedServers.length === 0
    ) {
      showToast(
        t('settings.selectAtLeastOneExcludedGroupOrServer') ||
          'Please select at least one group or server to exclude',
        'error',
      );
      return;
    }

    let expiresInDays: number | undefined;
    if (newBearerKey.expiryPreset !== 'none') {
      const rawDays =
        newBearerKey.expiryPreset === 'custom'
          ? newBearerKey.customExpiryDays
          : newBearerKey.expiryPreset;
      const parsedDays = validateExpiresInDaysInput(rawDays);
      if (parsedDays === null || Number.isNaN(parsedDays)) {
        showToast(
          t('settings.bearerKeyInvalidExpiresInDays') ||
            'Expiration must be a whole number of days between 1 and 3650.',
          'error',
        );
        return;
      }
      expiresInDays = parsedDays;
    }

    const created = await createBearerKey({
      name: newBearerKey.name.trim(),
      enabled: newBearerKey.enabled,
      kind: isAdmin ? newBearerKey.kind : 'user',
      owner: isAdmin && newBearerKey.kind === 'user' ? newBearerKey.owner : undefined,
      accessType: newBearerKey.accessType,
      allowedGroups:
        (newBearerKey.accessType === 'groups' || newBearerKey.accessType === 'custom') &&
        newSelectedGroups.length > 0
          ? newSelectedGroups
          : undefined,
      allowedServers:
        (newBearerKey.accessType === 'servers' || newBearerKey.accessType === 'custom') &&
        newSelectedServers.length > 0
          ? newSelectedServers
          : undefined,
      excludedGroups:
        newBearerKey.accessType === 'exclude' && newSelectedExcludedGroups.length > 0
          ? newSelectedExcludedGroups
          : undefined,
      excludedServers:
        newBearerKey.accessType === 'exclude' && newSelectedExcludedServers.length > 0
          ? newSelectedExcludedServers
          : undefined,
      ...(expiresInDays !== undefined ? { expiresInDays } : {}),
    } as BearerKeyWritePayload & Pick<BearerKey, 'name'>);

    if (!created) return;
    setCreatedBearerToken(created.token);
    setCopiedNewToken(false);
    setNewBearerKey({
      name: '',
      enabled: true,
      kind: 'system',
      owner: '',
      accessType: 'all',
      expiryPreset: 'none',
      customExpiryDays: '30',
    });
    setNewSelectedGroups([]);
    setNewSelectedServers([]);
    setNewSelectedExcludedGroups([]);
    setNewSelectedExcludedServers([]);
    setShowAddBearerKeyForm(false);
    await refreshBearerKeys();
  };

  const handleSaveExistingBearerKey = async (
    id: string,
    payload: {
      name: string;
      enabled: boolean;
      accessType: 'all' | 'groups' | 'servers' | 'custom' | 'exclude';
      allowedGroups: string;
      allowedServers: string;
      excludedGroups: string;
      excludedServers: string;
      expiresInDays?: number | null;
    },
  ) => {
    const updated = await updateBearerKey(id, {
      name: payload.name,
      enabled: payload.enabled,
      accessType: payload.accessType,
      allowedGroups: parseCommaSeparated(payload.allowedGroups),
      allowedServers: parseCommaSeparated(payload.allowedServers),
      excludedGroups: parseCommaSeparated(payload.excludedGroups),
      excludedServers: parseCommaSeparated(payload.excludedServers),
      ...(payload.expiresInDays !== undefined ? { expiresInDays: payload.expiresInDays } : {}),
    });
    return updated !== null;
  };

  const handleConfirmDeleteKey = async () => {
    if (!keyToDelete) return;
    const id = keyToDelete.id;
    setKeyToDelete(null);
    await deleteBearerKey(id);
    await refreshBearerKeys();
  };

  return (
    <>
      <SettingsCard
        id="bearer-keys"
        title={t('settings.bearerKeysSectionTitle') || 'Bearer authentication keys'}
        description={t('settings.bearerKeysSectionDescription')}
        icon={<Key size={15} />}
        badge={
          <div className="flex items-center gap-2">
            {isAdmin && <SettingsStatusBadge active={routingConfig.enableBearerAuth} />}
            <span className="hub-tag hub-num">{bearerKeys.length}</span>
          </div>
        }
        dirty={sectionDirty}
        overflowVisible
        highlighted={highlightedSection === 'bearer-keys'}
      >
        {isAdmin && (
          <div className="space-y-3">
            <SettingsToggleRow
              id="enable-bearer-auth"
              label={t('settings.enableBearerAuth') || 'Enable Bearer Authentication'}
              description={t('settings.enableBearerAuthDescription')}
              checked={routingConfig.enableBearerAuth}
              disabled={routingBusy}
              onCheckedChange={(checked) => void updateRoutingConfig('enableBearerAuth', checked)}
            />

            <SettingsRow
              htmlFor="bearer-auth-header-name"
              label={t('settings.bearerAuthHeaderName')}
              description={t('settings.bearerAuthHeaderNameDescription')}
            >
              <input
                id="bearer-auth-header-name"
                type="text"
                value={headerDraft.values.bearerAuthHeaderName}
                onChange={(e) => headerDraft.setField('bearerAuthHeaderName', e.target.value)}
                placeholder={t('settings.bearerAuthHeaderNamePlaceholder')}
                className={`${settingsInputClass} mono`}
                disabled={routingBusy}
              />
            </SettingsRow>

            {headerDraft.dirty && (
              <SettingsSaveBar
                dirty={headerDraft.dirty}
                saving={savingRouting}
                disabled={initialLoading}
                onSave={handleSaveHeaderName}
                onDiscard={headerDraft.discard}
              />
            )}

            {!getRuntimeConfig().isHosted && (
              <SettingsToggleRow
                id="authorization-passthrough"
                label={t('settings.allowAuthorizationPassthrough')}
                description={t('settings.allowAuthorizationPassthroughDescription')}
                hint={
                  usesDefaultBearerHeader
                    ? t('settings.allowAuthorizationPassthroughRequirement')
                    : undefined
                }
                checked={routingConfig.allowAuthorizationPassthrough}
                disabled={
                  routingBusy ||
                  (!routingConfig.allowAuthorizationPassthrough && usesDefaultBearerHeader)
                }
                onCheckedChange={(checked) =>
                  void updateRoutingConfig('allowAuthorizationPassthrough', checked)
                }
              />
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            {bearerKeys.length > 0 && bearerKeyScopeFilterOptions.length > 1 && (
              <>
                <label
                  htmlFor="bearer-key-scope-filter"
                  className="text-xs font-medium text-[var(--hub-ink-2)]"
                >
                  {t('settings.bearerKeyScopeFilter') || 'Filter by scope'}
                </label>
                <Select
                  id="bearer-key-scope-filter"
                  className="min-w-44"
                  value={bearerKeyScopeFilter}
                  onChange={(nextValue) =>
                    setBearerKeyScopeFilter(nextValue as BearerKeyScopeFilterValue)
                  }
                  options={bearerKeyScopeFilterOptions}
                />
              </>
            )}
          </div>

          {!showAddBearerKeyForm && (
            <button
              type="button"
              disabled={keysBusy}
              onClick={() => setShowAddBearerKeyForm(true)}
              className="hub-btn primary"
            >
              <Plus size={14} aria-hidden="true" />
              {t('settings.addBearerKey') || 'Add bearer key'}
            </button>
          )}
        </div>

        {expiringOrExpiredCount > 0 && (
          <SettingsAlert variant="warning">
            <span className="text-xs font-medium">
              {t('settings.bearerKeyExpiringWarning', { count: expiringOrExpiredCount }) ||
                `${expiringOrExpiredCount} bearer key(s) expire within 7 days or have already expired.`}
            </span>
          </SettingsAlert>
        )}

        {bearerKeys.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--hub-line)] p-6 text-center text-xs text-[var(--hub-ink-3)]">
            {t('settings.noBearerKeys') || 'No bearer keys configured yet.'}
          </div>
        ) : (
          <div className="@container overflow-hidden rounded-lg border border-[var(--hub-line)]">
            <table className="w-full table-fixed divide-y divide-[var(--hub-line-2)]">
              <thead className="bg-[var(--hub-bg-2)]">
                <tr>
                  <th
                    scope="col"
                    className="px-3 py-2.5 text-left text-[11px] font-medium uppercase tracking-wider text-[var(--hub-ink-3)]"
                  >
                    {t('settings.bearerKeyName') || 'Name'}
                  </th>
                  <th
                    scope="col"
                    className="hidden @[1000px]:table-cell w-[270px] px-3 py-2.5 text-left text-[11px] font-medium uppercase tracking-wider text-[var(--hub-ink-3)]"
                  >
                    {t('settings.bearerKeyToken') || 'Token'}
                  </th>
                  <th
                    scope="col"
                    aria-sort={
                      sortBy === 'status'
                        ? sortDirection === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                    className="w-[124px] px-3 py-2.5 text-left text-[11px] font-medium uppercase tracking-wider text-[var(--hub-ink-3)]"
                  >
                    <button
                      type="button"
                      onClick={() => handleToggleSort('status')}
                      className="inline-flex items-center gap-1 whitespace-nowrap uppercase tracking-wider hover:text-[var(--hub-ink)]"
                    >
                      {t('settings.bearerKeyStatus') || 'Status'}
                      {sortBy === 'status' ? (
                        sortDirection === 'asc' ? (
                          <ArrowUp size={12} aria-hidden="true" />
                        ) : (
                          <ArrowDown size={12} aria-hidden="true" />
                        )
                      ) : (
                        <ArrowUpDown size={12} aria-hidden="true" />
                      )}
                    </button>
                  </th>
                  <th
                    scope="col"
                    aria-sort={
                      sortBy === 'lastUsed'
                        ? sortDirection === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                    className="hidden @[900px]:table-cell w-[130px] px-3 py-2.5 text-left text-[11px] font-medium uppercase tracking-wider text-[var(--hub-ink-3)]"
                  >
                    <button
                      type="button"
                      onClick={() => handleToggleSort('lastUsed')}
                      className="inline-flex items-center gap-1 whitespace-nowrap uppercase tracking-wider hover:text-[var(--hub-ink)]"
                    >
                      {t('settings.bearerKeyLastUsed') || 'Last used'}
                      {sortBy === 'lastUsed' ? (
                        sortDirection === 'asc' ? (
                          <ArrowUp size={12} aria-hidden="true" />
                        ) : (
                          <ArrowDown size={12} aria-hidden="true" />
                        )
                      ) : (
                        <ArrowUpDown size={12} aria-hidden="true" />
                      )}
                    </button>
                  </th>
                  <th
                    scope="col"
                    className="hidden @[640px]:table-cell px-3 py-2.5 text-left text-[11px] font-medium uppercase tracking-wider text-[var(--hub-ink-3)]"
                  >
                    {t('settings.bearerKeyAccessType') || 'Access Scope'}
                  </th>
                  <th
                    scope="col"
                    className="w-[104px] px-2 py-2.5 text-right text-[11px] font-medium uppercase tracking-wider text-[var(--hub-ink-3)]"
                  >
                    {t('common.actions') || 'Actions'}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--hub-line-2)] bg-[var(--hub-surface)]">
                {filteredBearerKeys.map((key) => (
                  <BearerKeyRow
                    key={key.id}
                    keyData={key}
                    now={now}
                    busy={keysBusy}
                    availableServers={availableServers}
                    ownServerOptions={ownServerOptions}
                    personalServerLabels={personalServerLabels}
                    availableGroups={
                      (key.kind ?? 'system') === 'system' ? availableGroups : personalGroupOptions
                    }
                    isAdmin={isAdmin}
                    onSave={handleSaveExistingBearerKey}
                    onRequestDelete={setKeyToDelete}
                    onReset={setKeyToReset}
                    onEditingChange={handleRowEditingChange}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {showAddBearerKeyForm && (
          <div className="space-y-4 rounded-lg border border-[var(--hub-line)] bg-[var(--hub-bg-2)] p-4">
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-2 text-[13px] font-medium text-[var(--hub-ink)]">
                <Plus size={14} className="text-[var(--hub-accent)]" aria-hidden="true" />
                {t('settings.addBearerKey') || 'Add bearer key'}
              </h3>
              <button
                type="button"
                className="hub-icon-btn sm"
                aria-label={t('common.cancel')}
                onClick={() => setShowAddBearerKeyForm(false)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-12">
              <div className="md:col-span-4">
                <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                  {t('settings.bearerKeyName') || 'Name'}
                </label>
                <input
                  type="text"
                  className={settingsInputClass}
                  placeholder={t('settings.bearerKeyNamePlaceholder')}
                  value={newBearerKey.name}
                  onChange={(e) => setNewBearerKey((prev) => ({ ...prev, name: e.target.value }))}
                  disabled={keysBusy}
                />
              </div>
              {isAdmin && (
                <div className="md:col-span-4">
                  <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                    {t('settings.bearerKeyKind') || 'Key type'}
                  </label>
                  <Select
                    className="w-full"
                    value={newBearerKey.kind}
                    onChange={(nextValue) =>
                      setNewBearerKey((prev) => ({
                        ...prev,
                        kind: nextValue as 'system' | 'user',
                        accessType: 'all',
                      }))
                    }
                    disabled={keysBusy}
                    options={[
                      {
                        value: 'system',
                        label: t('settings.bearerKeyKindSystem') || 'System-level',
                      },
                      {
                        value: 'user',
                        label: t('settings.bearerKeyKindUser') || 'User-level',
                      },
                    ]}
                  />
                </div>
              )}
              {isAdmin && newBearerKey.kind === 'user' && (
                <div className="md:col-span-4">
                  <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                    {t('settings.bearerKeyOwner') || 'Owner'}
                  </label>
                  <Select
                    className="w-full"
                    value={newBearerKey.owner}
                    mutedWhenEmpty
                    onChange={(nextValue) => {
                      setNewBearerKey((prev) => ({ ...prev, owner: nextValue }));
                      setNewSelectedServers([]);
                    }}
                    disabled={keysBusy}
                    options={[
                      {
                        value: '',
                        label: t('settings.bearerKeySelectOwner') || 'Select user...',
                      },
                      ...users.map((user) => ({
                        value: user.username,
                        label: user.username,
                      })),
                    ]}
                  />
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-end gap-4">
              <div className="w-40">
                <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                  {t('settings.bearerKeyEnabled') || 'Status'}
                </label>
                <div className="flex h-8 items-center justify-between rounded-[7px] border border-[var(--hub-line)] bg-[var(--hub-surface)] px-2.5">
                  <span className="text-xs text-[var(--hub-ink-2)]">
                    {newBearerKey.enabled ? t('common.active') : t('common.inactive')}
                  </span>
                  <Switch
                    size="compact"
                    disabled={keysBusy}
                    checked={newBearerKey.enabled}
                    onCheckedChange={(checked) =>
                      setNewBearerKey((prev) => ({ ...prev, enabled: checked }))
                    }
                  />
                </div>
              </div>

              <div className="w-44">
                <label
                  htmlFor="new-bearer-key-expiration"
                  className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
                >
                  {t('settings.bearerKeyExpiration') || 'Expiration'}
                </label>
                <Select
                  id="new-bearer-key-expiration"
                  className="w-full"
                  value={newBearerKey.expiryPreset}
                  onChange={(nextValue) =>
                    setNewBearerKey((prev) => ({
                      ...prev,
                      expiryPreset: nextValue as CreateExpiryPreset,
                    }))
                  }
                  disabled={keysBusy}
                  options={[
                    {
                      value: 'none',
                      label: t('settings.bearerKeyExpirationNever') || 'Never expires',
                    },
                    {
                      value: '7',
                      label: t('settings.bearerKeyExpirationDaysPreset', { count: 7 }) || '7 days',
                    },
                    {
                      value: '30',
                      label:
                        t('settings.bearerKeyExpirationDaysPreset', { count: 30 }) || '30 days',
                    },
                    {
                      value: '90',
                      label:
                        t('settings.bearerKeyExpirationDaysPreset', { count: 90 }) || '90 days',
                    },
                    {
                      value: '365',
                      label:
                        t('settings.bearerKeyExpirationDaysPreset', { count: 365 }) || '365 days',
                    },
                    {
                      value: 'custom',
                      label: t('settings.bearerKeyExpirationCustom') || 'Custom (days)',
                    },
                  ]}
                />
              </div>

              {newBearerKey.expiryPreset === 'custom' && (
                <div className="w-32">
                  <label
                    htmlFor="new-bearer-key-expiration-days"
                    className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
                  >
                    {t('settings.bearerKeyExpirationDaysLabel') || 'Days (1-3650)'}
                  </label>
                  <input
                    id="new-bearer-key-expiration-days"
                    type="number"
                    min={BEARER_KEY_MIN_EXPIRES_IN_DAYS}
                    max={BEARER_KEY_MAX_EXPIRES_IN_DAYS}
                    step={1}
                    className={settingsInputClass}
                    value={newBearerKey.customExpiryDays}
                    onChange={(e) =>
                      setNewBearerKey((prev) => ({ ...prev, customExpiryDays: e.target.value }))
                    }
                    disabled={keysBusy}
                  />
                </div>
              )}

              <div className="w-52">
                <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                  {t('settings.bearerKeyAccessType') || 'Access scope'}
                </label>
                <Select
                  className="w-full"
                  value={newBearerKey.accessType}
                  onChange={(nextValue) =>
                    setNewBearerKey((prev) => ({
                      ...prev,
                      accessType: nextValue as 'all' | 'groups' | 'servers' | 'custom' | 'exclude',
                    }))
                  }
                  disabled={keysBusy}
                  options={[
                    {
                      value: 'all',
                      label: t(
                        isAdmin && newBearerKey.kind === 'system'
                          ? 'settings.bearerKeyAccessAll'
                          : 'settings.bearerKeyAccessUserVisibility',
                      ),
                    },
                    {
                      value: 'groups',
                      label: t('settings.bearerKeyAccessGroups') || 'Specific Groups',
                    },
                    {
                      value: 'servers',
                      label: t('settings.bearerKeyAccessServers') || 'Specific Servers',
                    },
                    ...(isAdmin && newBearerKey.kind === 'system'
                      ? [
                          {
                            value: 'custom',
                            label:
                              t('settings.bearerKeyAccessCustom') || 'Custom (Groups & Servers)',
                          },
                          {
                            value: 'exclude',
                            label:
                              t('settings.bearerKeyAccessExclude') ||
                              'All except selected groups/servers',
                          },
                        ]
                      : []),
                  ]}
                />
              </div>

              {(!isAdmin || newBearerKey.kind === 'user') && (
                <p className="w-full text-xs text-[var(--hub-ink-3)]">
                  {t(
                    newBearerKey.accessType === 'servers'
                      ? 'settings.bearerKeyPersonalServerScopeHint'
                      : 'settings.bearerKeyPersonalScopeHint',
                  )}
                </p>
              )}

              {newBearerKey.accessType !== 'custom' && newBearerKey.accessType !== 'exclude' && (
                <div className="min-w-[200px] flex-1">
                  <label
                    className={`mb-1 block text-xs font-medium ${newBearerKey.accessType === 'all' ? 'text-[var(--hub-ink-3)]' : 'text-[var(--hub-ink-2)]'}`}
                  >
                    {newUsesGroupSelector
                      ? t('settings.bearerKeyAllowedGroups') || 'Allowed groups'
                      : t('settings.bearerKeyAllowedServers') || 'Allowed servers'}
                  </label>
                  <MultiSelect
                    options={
                      newUsesGroupSelector
                        ? isAdmin && newBearerKey.kind === 'system'
                          ? availableGroups
                          : personalGroupOptions
                        : newIsPersonal
                          ? newPersonalServerOptions
                          : availableServers
                    }
                    selected={newUsesGroupSelector ? newSelectedGroups : newSelectedServers}
                    onChange={newUsesGroupSelector ? setNewSelectedGroups : setNewSelectedServers}
                    placeholder={
                      newUsesGroupSelector
                        ? t('settings.selectGroups') || 'Select groups...'
                        : t('settings.selectServers') || 'Select servers...'
                    }
                    disabled={keysBusy || newBearerKey.accessType === 'all'}
                  />
                </div>
              )}

              {isAdmin &&
                newBearerKey.kind === 'system' &&
                newBearerKey.accessType === 'custom' && (
                  <>
                    <div className="min-w-[200px] flex-1">
                      <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                        {t('settings.bearerKeyAllowedGroups') || 'Allowed groups'}
                      </label>
                      <MultiSelect
                        options={availableGroups}
                        selected={newSelectedGroups}
                        onChange={setNewSelectedGroups}
                        placeholder={t('settings.selectGroups') || 'Select groups...'}
                        disabled={keysBusy}
                      />
                    </div>
                    <div className="min-w-[200px] flex-1">
                      <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                        {t('settings.bearerKeyAllowedServers') || 'Allowed servers'}
                      </label>
                      <MultiSelect
                        options={availableServers}
                        selected={newSelectedServers}
                        onChange={setNewSelectedServers}
                        placeholder={t('settings.selectServers') || 'Select servers...'}
                        disabled={keysBusy}
                      />
                    </div>
                  </>
                )}

              {isAdmin &&
                newBearerKey.kind === 'system' &&
                newBearerKey.accessType === 'exclude' && (
                  <>
                    <div className="min-w-[200px] flex-1">
                      <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                        {t('settings.bearerKeyExcludedGroups') || 'Excluded groups'}
                      </label>
                      <MultiSelect
                        options={availableGroups}
                        selected={newSelectedExcludedGroups}
                        onChange={setNewSelectedExcludedGroups}
                        placeholder={t('settings.selectGroups') || 'Select groups...'}
                        disabled={keysBusy}
                      />
                    </div>
                    <div className="min-w-[200px] flex-1">
                      <label className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]">
                        {t('settings.bearerKeyExcludedServers') || 'Excluded servers'}
                      </label>
                      <MultiSelect
                        options={availableServers}
                        selected={newSelectedExcludedServers}
                        onChange={setNewSelectedExcludedServers}
                        placeholder={t('settings.selectServers') || 'Select servers...'}
                        disabled={keysBusy}
                      />
                    </div>
                  </>
                )}

              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddBearerKeyForm(false)}
                  className="hub-btn"
                >
                  {t('common.cancel') || 'Cancel'}
                </button>
                <button
                  type="button"
                  onClick={handleCreateBearerKey}
                  disabled={keysBusy}
                  className="hub-btn primary"
                >
                  {t('settings.addBearerKeyButton') || 'Create Key'}
                </button>
              </div>
            </div>
          </div>
        )}

        {createdBearerToken && (
          <SettingsAlert variant="warning">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">
                {t('settings.bearerKeyShownOnce') ||
                  'Copy this token now. It will not be shown again.'}
              </span>
              <button
                type="button"
                className="hub-btn sm"
                onClick={async () => {
                  const ok = await copyText(createdBearerToken);
                  setCopiedNewToken(ok);
                  showToast(
                    ok ? t('common.copySuccess') || 'Copied' : t('common.copyFailed'),
                    ok ? 'success' : 'error',
                  );
                }}
              >
                {copiedNewToken ? <Check size={12} /> : <Copy size={12} />}
                {copiedNewToken ? t('common.copied') : t('common.copy')}
              </button>
            </div>
            <div className="hub-mono mt-2 break-all rounded border border-amber-300/60 bg-[var(--hub-surface)] px-2.5 py-1.5 text-xs text-[var(--hub-ink)]">
              {createdBearerToken}
            </div>
          </SettingsAlert>
        )}
      </SettingsCard>

      {keyToReset && (
        <ResetBearerKeyDialog
          keyData={keyToReset}
          onClose={() => setKeyToReset(null)}
          onReset={async () => {
            setCreatedBearerToken('');
            await refreshBearerKeys();
          }}
        />
      )}

      <ConfirmDialog
        isOpen={keyToDelete !== null}
        onClose={() => setKeyToDelete(null)}
        onConfirm={() => void handleConfirmDeleteKey()}
        title={t('common.delete')}
        message={
          keyToDelete
            ? `${t('settings.deleteBearerKeyConfirm') || 'Delete this key?'} (${keyToDelete.name})`
            : ''
        }
        confirmText={t('common.delete')}
        variant="danger"
      />
    </>
  );
};

export default BearerKeysSection;
