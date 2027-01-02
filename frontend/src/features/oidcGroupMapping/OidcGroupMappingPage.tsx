import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Edit3,
  Plus,
  RefreshCw,
  Trash2,
  UsersRound,
  X,
} from 'lucide-react';
import { Select } from '@/components/ui/Select';
import { Switch } from '@/components/ui/ToggleGroup';
import { StatusDot } from '@/components/ui/StatusDot';
import {
  clearOidcManagedGrants,
  createOidcGroupMapping,
  deleteOidcGroupMapping,
  fetchLocalUserGroups,
  fetchOidcGroupDiagnostics,
  fetchOidcGroupMappingConfig,
  fetchOidcGroupMappings,
  saveOidcGroupMappingConfig,
  updateOidcGroupMapping,
} from './api';
import type {
  LocalUserGroupOption,
  OidcGroupMappingConfig,
  OidcGroupMappingRule,
  OidcGroupSyncDiagnostic,
} from './types';

type TabId = 'mappings' | 'settings' | 'diagnostics';

const OidcGroupMappingPage: React.FC = () => {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<TabId>('mappings');
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [config, setConfig] = useState<OidcGroupMappingConfig | null>(null);
  const [mappings, setMappings] = useState<OidcGroupMappingRule[]>([]);
  const [diagnostics, setDiagnostics] = useState<OidcGroupSyncDiagnostic[]>([]);
  const [localGroups, setLocalGroups] = useState<LocalUserGroupOption[]>([]);

  // Settings form state
  const [enabled, setEnabled] = useState(false);
  const [providerId, setProviderId] = useState('oidc');
  const [trustedIssuer, setTrustedIssuer] = useState('');
  const [expectedTenantId, setExpectedTenantId] = useState('');
  const [groupClaimName, setGroupClaimName] = useState('groups');
  const [savingSettings, setSavingSettings] = useState(false);
  const [clearingGrants, setClearingGrants] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);

  // Mapping modal state
  const [showMappingModal, setShowMappingModal] = useState(false);
  const [editingRule, setEditingRule] = useState<OidcGroupMappingRule | null>(null);
  const [ruleExternalId, setRuleExternalId] = useState('');
  const [ruleLabel, setRuleLabel] = useState('');
  const [ruleLocalGroupId, setRuleLocalGroupId] = useState('');
  const [ruleEnabled, setRuleEnabled] = useState(true);
  const [savingRule, setSavingRule] = useState(false);
  const [ruleToDelete, setRuleToDelete] = useState<OidcGroupMappingRule | null>(null);
  const [deletingRule, setDeletingRule] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      setLoading(true);
      const [cfgRes, mapRes, diagRes, ugRes] = await Promise.all([
        fetchOidcGroupMappingConfig(),
        fetchOidcGroupMappings(),
        fetchOidcGroupDiagnostics(),
        fetchLocalUserGroups(),
      ]);

      if (!cfgRes.success) {
        if ((cfgRes as { code?: string }).code === 'unavailable') {
          setUnavailable(true);
          return;
        }
        setError(cfgRes.message || 'Failed to load OIDC group mapping configuration');
        return;
      }

      setUnavailable(false);
      if (cfgRes.data) {
        setConfig(cfgRes.data);
        setEnabled(cfgRes.data.enabled);
        setProviderId(cfgRes.data.providerId);
        setTrustedIssuer(cfgRes.data.trustedIssuer ?? '');
        setExpectedTenantId(cfgRes.data.expectedTenantId ?? '');
        setGroupClaimName(cfgRes.data.groupClaimName);
      }
      setMappings(mapRes.success && Array.isArray(mapRes.data) ? mapRes.data : []);
      setDiagnostics(diagRes.success && Array.isArray(diagRes.data) ? diagRes.data : []);
      setLocalGroups(ugRes.success && Array.isArray(ugRes.data) ? ugRes.data : []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load OIDC group mapping');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSavingSettings(true);
      setNotice(null);
      const res = await saveOidcGroupMappingConfig({
        enabled,
        providerId: providerId.trim(),
        trustedIssuer: trustedIssuer.trim() || null,
        expectedTenantId: expectedTenantId.trim() || null,
        groupClaimName: groupClaimName.trim() || 'groups',
      });
      if (!res.success) {
        setError(res.message || 'Failed to save settings');
        return;
      }
      if (res.data) {
        setConfig(res.data);
        setExpectedTenantId(res.data.expectedTenantId ?? '');
        setTrustedIssuer(res.data.trustedIssuer ?? '');
      }
      setError(null);
      setNotice(t('eeOidcGroups.settingsSaved'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleClearGrants = async () => {
    try {
      setClearingGrants(true);
      const res = await clearOidcManagedGrants();
      if (!res.success) {
        setError(res.message || 'Failed to clear synced memberships');
        return;
      }
      setShowClearConfirm(false);
      setError(null);
      setNotice(t('eeOidcGroups.rollbackDone', { count: res.data?.clearedUsers ?? 0 }));
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear synced memberships');
    } finally {
      setClearingGrants(false);
    }
  };

  const openCreateModal = () => {
    setEditingRule(null);
    setRuleExternalId('');
    setRuleLabel('');
    setRuleLocalGroupId(localGroups[0]?.id ?? '');
    setRuleEnabled(true);
    setShowMappingModal(true);
  };

  const openEditModal = (rule: OidcGroupMappingRule) => {
    setEditingRule(rule);
    setRuleExternalId(rule.externalGroupId);
    setRuleLabel(rule.externalGroupLabel ?? '');
    setRuleLocalGroupId(rule.localUserGroupId);
    setRuleEnabled(rule.enabled);
    setShowMappingModal(true);
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleLocalGroupId) {
      setError(t('eeOidcGroups.localGroupPlaceholder'));
      return;
    }
    try {
      setSavingRule(true);
      const res = editingRule
        ? await updateOidcGroupMapping(editingRule.id, {
            externalGroupLabel: ruleLabel.trim() || null,
            localUserGroupId: ruleLocalGroupId,
            enabled: ruleEnabled,
          })
        : await createOidcGroupMapping({
            externalGroupId: ruleExternalId.trim(),
            externalGroupLabel: ruleLabel.trim() || null,
            localUserGroupId: ruleLocalGroupId,
            enabled: ruleEnabled,
          });
      if (!res.success) {
        setError(res.message || 'Failed to save mapping');
        return;
      }
      setShowMappingModal(false);
      setError(null);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save mapping');
    } finally {
      setSavingRule(false);
    }
  };

  const handleConfirmDeleteRule = async () => {
    if (!ruleToDelete) return;
    try {
      setDeletingRule(true);
      const res = await deleteOidcGroupMapping(ruleToDelete.id);
      if (!res.success) {
        setError(res.message || 'Failed to delete mapping');
        return;
      }
      setRuleToDelete(null);
      setError(null);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete mapping');
    } finally {
      setDeletingRule(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-[15px] font-semibold" style={{ color: 'var(--hub-ink)' }}>
            {t('eeOidcGroups.title')}
          </h2>
          <p className="hub-sub">{t('eeOidcGroups.subtitle')}</p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            className="hub-btn"
            disabled={loading}
            onClick={() => void loadAll()}
            aria-label={t('common.refresh')}
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> {t('common.refresh')}
          </button>
          {!unavailable && activeTab === 'mappings' && (
            <button type="button" className="hub-btn primary" onClick={openCreateModal}>
              <Plus size={13} /> {t('eeOidcGroups.addMapping')}
            </button>
          )}
        </div>
      </div>

      {unavailable ? (
        <div
          className="hub-card flex items-start gap-3"
          style={{
            padding: '16px 20px',
            borderColor: 'oklch(0.84 0.12 80)',
            background: 'oklch(0.97 0.04 85)',
            color: 'oklch(0.42 0.14 70)',
          }}
        >
          <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" />
          <div>
            <h3 className="text-sm font-semibold">{t('eeOidcGroups.unavailableTitle')}</h3>
            <p className="mt-1 text-[13px] opacity-90">{t('eeOidcGroups.unavailable')}</p>
          </div>
        </div>
      ) : (
        <>
          {config?.envKillSwitchActive && (
            <div
              className="hub-card flex items-center gap-3"
              style={{
                padding: '10px 14px',
                borderColor: 'oklch(0.84 0.12 80)',
                background: 'oklch(0.97 0.04 85)',
                color: 'oklch(0.42 0.14 70)',
              }}
            >
              <AlertTriangle size={15} className="flex-shrink-0" />
              <span className="text-[13px]">{t('eeOidcGroups.envKillSwitchBanner')}</span>
            </div>
          )}

          {error && (
            <div
              className="hub-card flex items-center justify-between gap-3"
              style={{
                padding: '10px 14px',
                borderColor: 'oklch(0.85 0.1 25)',
                background: 'oklch(0.97 0.03 25)',
                color: 'oklch(0.4 0.18 25)',
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle size={14} className="flex-shrink-0" />
                <span className="truncate text-[13px]">{error}</span>
              </div>
              <button className="hub-icon-btn sm" onClick={() => setError(null)}>
                <X size={13} />
              </button>
            </div>
          )}

          {notice && (
            <div
              className="hub-card flex items-center justify-between gap-3"
              style={{
                padding: '10px 14px',
                borderColor: 'oklch(0.85 0.1 145)',
                background: 'oklch(0.97 0.03 145)',
                color: 'oklch(0.38 0.14 145)',
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2 size={14} className="flex-shrink-0" />
                <span className="truncate text-[13px]">{notice}</span>
              </div>
              <button className="hub-icon-btn sm" onClick={() => setNotice(null)}>
                <X size={13} />
              </button>
            </div>
          )}

          <div
            className="inline-flex items-center gap-1 p-1 rounded-lg"
            style={{
              background: 'var(--hub-bg-2)',
              border: '1px solid var(--hub-line)',
            }}
            role="tablist"
          >
            {(
              [
                ['mappings', t('eeOidcGroups.tabMappings')],
                ['settings', t('eeOidcGroups.tabSettings')],
                ['diagnostics', t('eeOidcGroups.tabDiagnostics')],
              ] as const
            ).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                role="tab"
                aria-selected={activeTab === tabId}
                className="px-3 py-1.5 rounded-md text-xs font-medium transition-colors"
                style={{
                  background: activeTab === tabId ? 'var(--hub-bg)' : 'transparent',
                  color: activeTab === tabId ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
                  boxShadow: activeTab === tabId ? '0 1px 2px rgba(0, 0, 0, 0.06)' : undefined,
                }}
                onClick={() => setActiveTab(tabId)}
              >
                {label}
              </button>
            ))}
          </div>

      {loading ? (
        <div className="hub-card p-10 text-center" style={{ color: 'var(--hub-ink-3)' }}>
          {t('app.loading')}
        </div>
      ) : activeTab === 'settings' ? (
        <div className="space-y-6 max-w-2xl">
          <form onSubmit={(e) => void handleSaveSettings(e)} className="hub-card p-6 space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div>
                <label
                  htmlFor="oidc-group-mapping-enabled"
                  className="text-sm font-medium"
                  style={{ color: 'var(--hub-ink)' }}
                >
                  {t('eeOidcGroups.enabledLabel')}
                </label>
                <p
                  id="oidc-group-mapping-enabled-desc"
                  className="text-xs mt-1"
                  style={{ color: 'var(--hub-ink-3)' }}
                >
                  {t('eeOidcGroups.enabledHint')}
                </p>
              </div>
              <Switch
                id="oidc-group-mapping-enabled"
                checked={enabled}
                onCheckedChange={setEnabled}
                aria-describedby="oidc-group-mapping-enabled-desc"
              />
            </div>

            <div>
              <label
                htmlFor="oidc-provider-id"
                className="block text-xs font-medium mb-1"
                style={{ color: 'var(--hub-ink-2)' }}
              >
                {t('eeOidcGroups.providerIdLabel')}
              </label>
              <input
                id="oidc-provider-id"
                type="text"
                value={providerId}
                onChange={(e) => setProviderId(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-md hub-mono"
                style={{
                  border: '1px solid var(--hub-line)',
                  background: 'var(--hub-bg)',
                  color: 'var(--hub-ink)',
                }}
                required
              />
              <p className="text-xs mt-1" style={{ color: 'var(--hub-ink-3)' }}>
                {t('eeOidcGroups.providerIdHint')}
              </p>
            </div>

            <div>
              <label
                htmlFor="oidc-trusted-issuer"
                className="block text-xs font-medium mb-1"
                style={{ color: 'var(--hub-ink-2)' }}
              >
                {t('eeOidcGroups.trustedIssuerLabel')}
              </label>
              <input
                id="oidc-trusted-issuer"
                type="url"
                value={trustedIssuer}
                onChange={(e) => setTrustedIssuer(e.target.value)}
                placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
                className="w-full px-3 py-2 text-sm rounded-md hub-mono"
                style={{
                  border: '1px solid var(--hub-line)',
                  background: 'var(--hub-bg)',
                  color: 'var(--hub-ink)',
                }}
              />
              <p className="text-xs mt-1" style={{ color: 'var(--hub-ink-3)' }}>
                {t('eeOidcGroups.trustedIssuerHint')}
              </p>
            </div>

            <div>
              <label
                htmlFor="oidc-tenant-id"
                className="block text-xs font-medium mb-1"
                style={{ color: 'var(--hub-ink-2)' }}
              >
                {t('eeOidcGroups.tenantIdLabel')}
              </label>
              <input
                id="oidc-tenant-id"
                type="text"
                value={expectedTenantId}
                onChange={(e) => setExpectedTenantId(e.target.value)}
                placeholder="00000000-0000-0000-0000-000000000000"
                className="w-full px-3 py-2 text-sm rounded-md hub-mono"
                style={{
                  border: '1px solid var(--hub-line)',
                  background: 'var(--hub-bg)',
                  color: 'var(--hub-ink)',
                }}
              />
              <p className="text-xs mt-1" style={{ color: 'var(--hub-ink-3)' }}>
                {t('eeOidcGroups.tenantIdHint')}
              </p>
            </div>

            <div>
              <label
                htmlFor="oidc-claim-name"
                className="block text-xs font-medium mb-1"
                style={{ color: 'var(--hub-ink-2)' }}
              >
                {t('eeOidcGroups.claimNameLabel')}
              </label>
              <input
                id="oidc-claim-name"
                type="text"
                value={groupClaimName}
                onChange={(e) => setGroupClaimName(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-md hub-mono"
                style={{
                  border: '1px solid var(--hub-line)',
                  background: 'var(--hub-bg)',
                  color: 'var(--hub-ink)',
                }}
                required
              />
              <p className="text-xs mt-1" style={{ color: 'var(--hub-ink-3)' }}>
                {t('eeOidcGroups.claimNameHint')}
              </p>
            </div>

            <div className="flex justify-end pt-2">
              <button type="submit" className="hub-btn primary" disabled={savingSettings}>
                {savingSettings ? t('common.saving') : t('eeOidcGroups.saveSettings')}
              </button>
            </div>
          </form>

          <div className="hub-card p-6 flex items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold" style={{ color: 'var(--hub-ink)' }}>
                {t('eeOidcGroups.rollbackTitle')}
              </h2>
              <p className="text-xs mt-1" style={{ color: 'var(--hub-ink-3)' }}>
                {t('eeOidcGroups.rollbackHint')}
              </p>
            </div>
            <button
              type="button"
              className="hub-btn danger flex-shrink-0"
              onClick={() => setShowClearConfirm(true)}
            >
              {t('eeOidcGroups.rollbackAction')}
            </button>
          </div>
        </div>
      ) : activeTab === 'diagnostics' ? (
        diagnostics.length === 0 ? (
          <div className="hub-card p-10 text-center" style={{ color: 'var(--hub-ink-3)' }}>
            {t('eeOidcGroups.emptyDiagnostics')}
          </div>
        ) : (
          <div className="hub-card @container">
            <table className="w-full table-fixed text-left text-[13px]">
              <thead>
                <tr
                  className="hub-mono border-b text-[11px] uppercase tracking-wider"
                  style={{ borderColor: 'var(--hub-line)', color: 'var(--hub-ink-3)' }}
                >
                  <th className="px-4 py-2.5 font-medium">{t('eeOidcGroups.colUser')}</th>
                  <th className="w-28 px-3 py-2.5 font-medium">{t('eeOidcGroups.colOutcome')}</th>
                  <th className="hidden px-3 py-2.5 font-medium @[520px]:table-cell">
                    {t('eeOidcGroups.colReason')}
                  </th>
                  <th className="hidden w-20 px-3 py-2.5 font-medium @[680px]:table-cell">
                    {t('eeOidcGroups.colMatched')}
                  </th>
                  <th className="hidden w-20 px-3 py-2.5 font-medium @[680px]:table-cell">
                    {t('eeOidcGroups.colGranted')}
                  </th>
                  <th className="hidden w-40 px-4 py-2.5 text-right font-medium @[820px]:table-cell">
                    {t('eeOidcGroups.colSyncedAt')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {diagnostics.map((item) => {
                  const userLabel = item.username || item.userId;
                  const reasonLabel = item.lastReasonCode || '—';
                  const syncedLabel = new Date(item.syncedAt).toLocaleString();
                  return (
                    <tr
                      key={item.userId}
                      className="border-b last:border-b-0"
                      style={{ borderColor: 'var(--hub-line)' }}
                    >
                      <td
                        className="truncate px-4 py-2.5 font-medium hub-mono"
                        title={userLabel}
                      >
                        {userLabel}
                      </td>
                      <td className="px-3 py-2.5">
                        <StatusDot
                          kind={item.lastStatus === 'success' ? 'ok' : 'err'}
                          label={
                            item.lastStatus === 'success'
                              ? t('eeOidcGroups.outcomeSuccess')
                              : t('eeOidcGroups.outcomeRejected')
                          }
                        />
                      </td>
                      <td
                        className="hidden truncate px-3 py-2.5 hub-mono text-xs @[520px]:table-cell"
                        style={{ color: 'var(--hub-ink-2)' }}
                        title={reasonLabel}
                      >
                        {reasonLabel}
                      </td>
                      <td className="hidden px-3 py-2.5 hub-mono @[680px]:table-cell">
                        {item.matchedMappingCount}
                      </td>
                      <td className="hidden px-3 py-2.5 hub-mono @[680px]:table-cell">
                        {item.grantedGroupCount}
                      </td>
                      <td
                        className="hidden truncate px-4 py-2.5 text-right text-xs hub-mono @[820px]:table-cell"
                        style={{ color: 'var(--hub-ink-3)' }}
                        title={syncedLabel}
                      >
                        {syncedLabel}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : mappings.length === 0 ? (
        <div className="hub-card p-10 text-center" style={{ color: 'var(--hub-ink-3)' }}>
          <div className="flex flex-col items-center gap-3">
            <div
              className="grid place-items-center"
              style={{
                width: 40,
                height: 40,
                borderRadius: 10,
                border: '1px solid var(--hub-line)',
                background: 'var(--hub-bg-2)',
              }}
            >
              <UsersRound size={18} />
            </div>
            <div className="font-medium text-[13px]" style={{ color: 'var(--hub-ink-2)' }}>
              {t('eeOidcGroups.emptyMappings')}
            </div>
            <button
              onClick={openCreateModal}
              className="hub-btn ghost sm"
              style={{ color: 'var(--hub-accent)' }}
            >
              <Plus size={13} /> {t('eeOidcGroups.addMapping')}
            </button>
          </div>
        </div>
      ) : (
        <div className="hub-card @container">
          <table className="w-full table-fixed text-left text-[13px]">
            <thead>
              <tr
                className="hub-mono border-b text-[11px] uppercase tracking-wider"
                style={{ borderColor: 'var(--hub-line)', color: 'var(--hub-ink-3)' }}
              >
                <th className="px-4 py-2.5 font-medium">{t('eeOidcGroups.colExternalGroup')}</th>
                <th className="hidden px-3 py-2.5 font-medium @[640px]:table-cell">
                  {t('eeOidcGroups.colLabel')}
                </th>
                <th className="w-[34%] px-3 py-2.5 font-medium @[640px]:w-auto">
                  {t('eeOidcGroups.colLocalGroup')}
                </th>
                <th className="hidden w-24 px-3 py-2.5 font-medium @[480px]:table-cell">
                  {t('eeOidcGroups.colStatus')}
                </th>
                <th className="w-20 px-4 py-2.5 text-right font-medium">{t('users.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {mappings.map((rule) => {
                const localGroupName = rule.localUserGroupName || rule.localUserGroupId;
                const labelText = rule.externalGroupLabel || '—';
                return (
                  <tr
                    key={rule.id}
                    onClick={() => openEditModal(rule)}
                    className="cursor-pointer border-b transition-colors last:border-b-0 hover:bg-black/[0.02] dark:hover:bg-white/[0.02]"
                    style={{ borderColor: 'var(--hub-line)' }}
                  >
                    <td
                      className="truncate px-4 py-2.5 hub-mono"
                      style={{ color: 'var(--hub-ink)' }}
                      title={rule.externalGroupId}
                    >
                      {rule.externalGroupId}
                    </td>
                    <td
                      className="hidden truncate px-3 py-2.5 @[640px]:table-cell"
                      style={{ color: 'var(--hub-ink-3)' }}
                      title={rule.externalGroupLabel || undefined}
                    >
                      {labelText}
                    </td>
                    <td
                      className="truncate px-3 py-2.5 font-medium"
                      style={{ color: 'var(--hub-ink)' }}
                      title={localGroupName}
                    >
                      {localGroupName}
                    </td>
                    <td className="hidden px-3 py-2.5 @[480px]:table-cell">
                      <StatusDot
                        kind={rule.enabled ? 'ok' : 'muted'}
                        label={
                          rule.enabled
                            ? t('eeOidcGroups.statusEnabled')
                            : t('eeOidcGroups.statusDisabled')
                        }
                      />
                    </td>
                    <td className="w-20 px-4 py-2.5 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          className="hub-icon-btn sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            openEditModal(rule);
                          }}
                          aria-label={t('users.edit')}
                          title={t('users.edit')}
                        >
                          <Edit3 size={13} />
                        </button>
                        <button
                          type="button"
                          className="hub-icon-btn sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRuleToDelete(rule);
                          }}
                          aria-label={t('common.delete')}
                          title={t('common.delete')}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {showMappingModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="hub-card w-full max-w-md p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-semibold" style={{ color: 'var(--hub-ink)' }}>
                {editingRule
                  ? t('eeOidcGroups.editModalTitle')
                  : t('eeOidcGroups.createModalTitle')}
              </h2>
              <button
                type="button"
                className="hub-icon-btn sm"
                onClick={() => setShowMappingModal(false)}
              >
                <X size={14} />
              </button>
            </div>
            <form onSubmit={(e) => void handleSaveRule(e)} className="space-y-4">
              <div>
                <label
                  htmlFor="mapping-external-id"
                  className="block text-xs font-medium mb-1"
                  style={{ color: 'var(--hub-ink-2)' }}
                >
                  {t('eeOidcGroups.externalGroupIdLabel')} *
                </label>
                <input
                  id="mapping-external-id"
                  type="text"
                  value={ruleExternalId}
                  onChange={(e) => setRuleExternalId(e.target.value)}
                  placeholder={t('eeOidcGroups.externalGroupIdPlaceholder')}
                  disabled={Boolean(editingRule)}
                  className="w-full px-3 py-2 text-sm rounded-md hub-mono"
                  style={{
                    border: '1px solid var(--hub-line)',
                    background: editingRule ? 'var(--hub-bg-2)' : 'var(--hub-bg)',
                    color: 'var(--hub-ink)',
                  }}
                  required
                />
              </div>
              <div>
                <label
                  htmlFor="mapping-label"
                  className="block text-xs font-medium mb-1"
                  style={{ color: 'var(--hub-ink-2)' }}
                >
                  {t('eeOidcGroups.labelOptional')}
                </label>
                <input
                  id="mapping-label"
                  type="text"
                  value={ruleLabel}
                  onChange={(e) => setRuleLabel(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-md"
                  style={{
                    border: '1px solid var(--hub-line)',
                    background: 'var(--hub-bg)',
                    color: 'var(--hub-ink)',
                  }}
                />
              </div>
              <div>
                <label
                  htmlFor="mapping-local-group"
                  className="block text-xs font-medium mb-1"
                  style={{ color: 'var(--hub-ink-2)' }}
                >
                  {t('eeOidcGroups.localGroupLabel')} *
                </label>
                <Select
                  id="mapping-local-group"
                  className="w-full"
                  mutedWhenEmpty
                  value={ruleLocalGroupId}
                  onChange={setRuleLocalGroupId}
                  placeholder={t('eeOidcGroups.localGroupPlaceholder')}
                  options={localGroups.map((g) => ({ value: g.id, label: g.name }))}
                />
              </div>
              <div className="flex items-center justify-between pt-1">
                <label
                  htmlFor="mapping-enabled"
                  className="text-xs font-medium"
                  style={{ color: 'var(--hub-ink-2)' }}
                >
                  {t('eeOidcGroups.statusEnabled')}
                </label>
                <Switch
                  id="mapping-enabled"
                  size="compact"
                  checked={ruleEnabled}
                  onCheckedChange={setRuleEnabled}
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  className="hub-btn"
                  onClick={() => setShowMappingModal(false)}
                  disabled={savingRule}
                >
                  {t('common.cancel')}
                </button>
                <button type="submit" className="hub-btn primary" disabled={savingRule}>
                  {savingRule ? t('common.saving') : t('common.save')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {ruleToDelete && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="hub-card max-w-md w-full p-6">
            <h3 className="text-base font-semibold mb-2" style={{ color: 'var(--hub-ink)' }}>
              {t('eeOidcGroups.deleteConfirmTitle')}
            </h3>
            <p className="text-sm mb-6" style={{ color: 'var(--hub-ink-3)' }}>
              {t('eeOidcGroups.deleteConfirmBody', {
                externalGroupId: ruleToDelete.externalGroupId,
              })}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="hub-btn"
                onClick={() => setRuleToDelete(null)}
                disabled={deletingRule}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="hub-btn danger"
                onClick={() => void handleConfirmDeleteRule()}
                disabled={deletingRule}
              >
                {t('common.delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {showClearConfirm && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="hub-card max-w-md w-full p-6">
            <h3 className="text-base font-semibold mb-2" style={{ color: 'var(--hub-ink)' }}>
              {t('eeOidcGroups.rollbackTitle')}
            </h3>
            <p className="text-sm mb-6" style={{ color: 'var(--hub-ink-3)' }}>
              {t('eeOidcGroups.rollbackConfirm')}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="hub-btn"
                onClick={() => setShowClearConfirm(false)}
                disabled={clearingGrants}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="hub-btn danger"
                onClick={() => void handleClearGrants()}
                disabled={clearingGrants}
              >
                {t('eeOidcGroups.rollbackAction')}
              </button>
            </div>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
};

export default OidcGroupMappingPage;
