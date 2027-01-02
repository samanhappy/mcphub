import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Plus,
  RefreshCw,
  Stethoscope,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Select } from '@/components/ui/Select';
import { Switch } from '@/components/ui/ToggleGroup';
import {
  createFederationProvider,
  deleteFederationProvider,
  deleteFederationTarget,
  diagnoseFederationProvider,
  getFederationStatus,
  listFederationProviders,
  listFederationTargets,
  updateFederationProvider,
  upsertFederationTarget,
  type UpsertProviderPayload,
  type UpsertTargetPayload,
} from './api';
import type {
  ClientAuthMethod,
  DiagnosticReport,
  FederationProtocol,
  FederationProviderRecord,
  FederationStatus,
  FederationTargetRecord,
} from './types';

const splitCsvOrSpace = (value: string): string[] =>
  value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const defaultProviderForm: UpsertProviderPayload = {
  name: '',
  protocol: 'keycloak_rfc8693',
  enabled: true,
  issuer: '',
  jwksUri: '',
  tokenEndpoint: '',
  tenantId: '',
  clientId: '',
  clientAuthMethod: 'client_secret_post',
  clientSecretRef: 'env:MCPHUB_FED_CLIENT_SECRET',
  hubAudience: '',
  allowedCallers: [],
  inboundScopes: [],
  allowedAlgorithms: ['RS256', 'ES256'],
};

const IdentityFederationPage: React.FC = () => {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'providers' | 'targets'>('providers');
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<FederationStatus | null>(null);
  const [providers, setProviders] = useState<FederationProviderRecord[]>([]);
  const [targets, setTargets] = useState<FederationTargetRecord[]>([]);
  const [diagnostic, setDiagnostic] = useState<DiagnosticReport | null>(null);

  // Provider form state
  const [showProviderForm, setShowProviderForm] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [providerForm, setProviderForm] = useState<UpsertProviderPayload>(defaultProviderForm);
  const [callersText, setCallersText] = useState('');
  const [inboundScopesText, setInboundScopesText] = useState('');

  // Target form state
  const [showTargetForm, setShowTargetForm] = useState(false);
  const [editingTargetServerId, setEditingTargetServerId] = useState<string | null>(null);
  const [targetServerId, setTargetServerId] = useState('');
  const [targetForm, setTargetForm] = useState<UpsertTargetPayload>({
    providerId: '',
    enabled: true,
    expectedUrl: '',
    targetAudience: '',
    targetScopes: [],
    requireExactDownstreamScopes: true,
  });
  const [targetScopesText, setTargetScopesText] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    setForbidden(false);
    const statusRes = await getFederationStatus();
    if (statusRes.status === 403) {
      setForbidden(true);
      setLoading(false);
      return;
    }
    if (!statusRes.success || !statusRes.data) {
      setError(statusRes.message || 'Failed to load federation status');
      setLoading(false);
      return;
    }
    setStatus(statusRes.data);
    if (!statusRes.data.enabled) {
      setProviders([]);
      setTargets([]);
      setLoading(false);
      return;
    }
    const [provRes, targetRes] = await Promise.all([
      listFederationProviders(),
      listFederationTargets(),
    ]);
    if (provRes.success && provRes.data) setProviders(provRes.data);
    if (targetRes.success && targetRes.data) setTargets(targetRes.data);
    if (!provRes.success) setError(provRes.message || 'Failed to load providers');
    else if (!targetRes.success) setError(targetRes.message || 'Failed to load targets');
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openCreateProvider = () => {
    setEditingProviderId(null);
    setProviderForm(defaultProviderForm);
    setCallersText('');
    setInboundScopesText('');
    setShowProviderForm(true);
  };

  const openEditProvider = (provider: FederationProviderRecord) => {
    setEditingProviderId(provider.id);
    setProviderForm({
      name: provider.name,
      protocol: provider.protocol,
      enabled: provider.enabled,
      issuer: provider.issuer,
      jwksUri: provider.jwksUri,
      tokenEndpoint: provider.tokenEndpoint,
      tenantId: provider.tenantId ?? '',
      clientId: provider.clientId,
      clientAuthMethod: provider.clientAuthMethod,
      clientSecretRef: provider.clientSecretRef,
      hubAudience: provider.hubAudience,
      allowedCallers: provider.allowedCallers,
      inboundScopes: provider.inboundScopes,
      allowedAlgorithms: provider.allowedAlgorithms,
    });
    setCallersText(provider.allowedCallers.join(', '));
    setInboundScopesText(provider.inboundScopes.join(' '));
    setShowProviderForm(true);
  };

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const payload: UpsertProviderPayload = {
      ...providerForm,
      ...(providerForm.protocol === 'entra_obo' ? { tenantId: providerForm.tenantId } : {}),
      allowedCallers: splitCsvOrSpace(callersText),
      inboundScopes: splitCsvOrSpace(inboundScopesText),
    };
    if (payload.protocol !== 'entra_obo') {
      delete payload.tenantId;
    }
    const res = editingProviderId
      ? await updateFederationProvider(editingProviderId, payload)
      : await createFederationProvider(payload);
    if (!res.success) {
      setError(res.message || 'Failed to save provider');
      return;
    }
    setShowProviderForm(false);
    await loadAll();
  };

  const handleDeleteProvider = async (id: string) => {
    setError(null);
    const res = await deleteFederationProvider(id);
    if (!res.success) {
      setError(res.message || 'Failed to delete provider');
      return;
    }
    if (diagnostic?.providerId === id) setDiagnostic(null);
    await loadAll();
  };

  const handleDiagnose = async (id: string) => {
    setError(null);
    const res = await diagnoseFederationProvider(id);
    if (!res.success || !res.data) {
      setError(res.message || 'Diagnostics failed');
      return;
    }
    setDiagnostic(res.data);
  };

  const openCreateTarget = () => {
    setEditingTargetServerId(null);
    setTargetServerId('');
    setTargetForm({
      providerId: providers[0]?.id ?? '',
      enabled: true,
      expectedUrl: '',
      targetAudience: '',
      targetScopes: [],
      requireExactDownstreamScopes: true,
    });
    setTargetScopesText('');
    setShowTargetForm(true);
  };

  const openEditTarget = (target: FederationTargetRecord) => {
    setEditingTargetServerId(target.serverId);
    setTargetServerId(target.serverId);
    setTargetForm({
      providerId: target.providerId,
      enabled: target.enabled,
      expectedUrl: target.expectedUrl,
      targetAudience: target.targetAudience,
      targetScopes: target.targetScopes,
      requireExactDownstreamScopes: target.requireExactDownstreamScopes,
    });
    setTargetScopesText(target.targetScopes.join(' '));
    setShowTargetForm(true);
  };

  const handleToggleTargetEnabled = async (target: FederationTargetRecord) => {
    setError(null);
    const res = await upsertFederationTarget(target.serverId, {
      providerId: target.providerId,
      enabled: !target.enabled,
      expectedUrl: target.expectedUrl,
      targetAudience: target.targetAudience,
      targetScopes: target.targetScopes,
      requireExactDownstreamScopes: target.requireExactDownstreamScopes,
    });
    if (!res.success) {
      setError(res.message || 'Failed to update target status');
      return;
    }
    await loadAll();
  };

  const handleSaveTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const serverIdToSave = editingTargetServerId ?? targetServerId.trim();
    const res = await upsertFederationTarget(serverIdToSave, {
      ...targetForm,
      targetScopes: splitCsvOrSpace(targetScopesText),
    });
    if (!res.success) {
      setError(res.message || 'Failed to enroll server target');
      return;
    }
    setShowTargetForm(false);
    setEditingTargetServerId(null);
    await loadAll();
  };

  const handleDeleteTarget = async (serverId: string) => {
    setError(null);
    const res = await deleteFederationTarget(serverId);
    if (!res.success) {
      setError(res.message || 'Failed to remove server target');
      return;
    }
    await loadAll();
  };

  if (forbidden) {
    return (
      <div
        className="hub-card"
        style={{
          padding: '16px 20px',
          borderColor: 'oklch(0.85 0.1 25)',
          background: 'oklch(0.97 0.03 25)',
          color: 'oklch(0.4 0.18 25)',
        }}
      >
        <h2 className="text-sm font-semibold">{t('eeFederation.forbiddenTitle')}</h2>
        <p className="mt-1 text-[13px] opacity-90">{t('eeFederation.forbiddenDescription')}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-[15px] font-semibold" style={{ color: 'var(--hub-ink)' }}>
            {t('eeFederation.title')}
          </h2>
          <p className="hub-sub">{t('eeFederation.subtitle')}</p>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="hub-btn"
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          {t('eeFederation.refresh')}
        </button>
      </div>

      {error && (
        <div
          className="hub-card text-[13px]"
          style={{
            padding: '10px 14px',
            borderColor: 'oklch(0.85 0.1 25)',
            background: 'oklch(0.97 0.03 25)',
            color: 'oklch(0.4 0.18 25)',
          }}
        >
          {error}
        </div>
      )}

      {!loading && status && !status.enabled && (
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
            <h3 className="text-sm font-semibold">{t('eeFederation.disabledTitle')}</h3>
            <p className="mt-1 text-[13px] opacity-90">{t('eeFederation.disabledDescription')}</p>
          </div>
        </div>
      )}

      {status?.enabled && (
        <>
          <div
            className="inline-flex items-center gap-1 p-1 rounded-lg"
            style={{
              background: 'var(--hub-bg-2)',
              border: '1px solid var(--hub-line)',
            }}
            role="tablist"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'providers'}
              onClick={() => setTab('providers')}
              className="px-3 py-1.5 rounded-md text-xs font-medium transition-colors"
              style={{
                background: tab === 'providers' ? 'var(--hub-bg)' : 'transparent',
                color: tab === 'providers' ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
                boxShadow: tab === 'providers' ? '0 1px 2px rgba(0, 0, 0, 0.06)' : undefined,
              }}
            >
              {t('eeFederation.tabs.providers')} ({providers.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'targets'}
              onClick={() => setTab('targets')}
              className="px-3 py-1.5 rounded-md text-xs font-medium transition-colors"
              style={{
                background: tab === 'targets' ? 'var(--hub-bg)' : 'transparent',
                color: tab === 'targets' ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
                boxShadow: tab === 'targets' ? '0 1px 2px rgba(0, 0, 0, 0.06)' : undefined,
              }}
            >
              {t('eeFederation.tabs.targets')} ({targets.length})
            </button>
          </div>

          {tab === 'providers' && (
            <div className="space-y-4">
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={openCreateProvider}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700"
                >
                  <Plus className="h-4 w-4" />
                  {t('eeFederation.providers.add')}
                </button>
              </div>

              {showProviderForm && (
                <form
                  onSubmit={(e) => void handleSaveProvider(e)}
                  className="rounded-lg border border-gray-200 dark:border-gray-800 p-4 space-y-3 bg-white dark:bg-gray-900"
                >
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <input
                      required
                      placeholder="Provider name (e.g. corp-keycloak)"
                      value={providerForm.name}
                      onChange={(e) => setProviderForm({ ...providerForm, name: e.target.value })}
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    <Select
                      aria-label="Identity provider protocol"
                      className="w-full"
                      value={providerForm.protocol}
                      onChange={(val) =>
                        setProviderForm({
                          ...providerForm,
                          protocol: val as FederationProtocol,
                        })
                      }
                      options={[
                        {
                          value: 'keycloak_rfc8693',
                          label: t('eeFederation.providers.keycloakLabel'),
                        },
                        {
                          value: 'casdoor_rfc8693',
                          label: t('eeFederation.providers.casdoorLabel'),
                        },
                        {
                          value: 'entra_obo',
                          label: t('eeFederation.providers.entraLabel'),
                        },
                      ]}
                    />
                    <input
                      required
                      placeholder="Issuer URL (https://...)"
                      value={providerForm.issuer}
                      onChange={(e) => setProviderForm({ ...providerForm, issuer: e.target.value })}
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    <input
                      required
                      placeholder="JWKS URI (https://...)"
                      value={providerForm.jwksUri}
                      onChange={(e) =>
                        setProviderForm({ ...providerForm, jwksUri: e.target.value })
                      }
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    <input
                      required
                      placeholder="Token Endpoint (https://...)"
                      value={providerForm.tokenEndpoint}
                      onChange={(e) =>
                        setProviderForm({ ...providerForm, tokenEndpoint: e.target.value })
                      }
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    {providerForm.protocol === 'entra_obo' && (
                      <input
                        required
                        placeholder="Entra Tenant ID (GUID)"
                        value={providerForm.tenantId ?? ''}
                        onChange={(e) =>
                          setProviderForm({ ...providerForm, tenantId: e.target.value })
                        }
                        className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                      />
                    )}
                    <input
                      required
                      placeholder="MCPHub Client ID"
                      value={providerForm.clientId}
                      onChange={(e) =>
                        setProviderForm({ ...providerForm, clientId: e.target.value })
                      }
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    <Select
                      aria-label="Client authentication method"
                      className="w-full"
                      value={providerForm.clientAuthMethod}
                      onChange={(val) =>
                        setProviderForm({
                          ...providerForm,
                          clientAuthMethod: val as ClientAuthMethod,
                        })
                      }
                      options={[
                        { value: 'client_secret_post', label: 'client_secret_post' },
                        { value: 'client_secret_basic', label: 'client_secret_basic' },
                      ]}
                    />
                    <input
                      required
                      placeholder="Secret Ref (env:MCPHUB_FED_...)"
                      value={providerForm.clientSecretRef}
                      onChange={(e) =>
                        setProviderForm({ ...providerForm, clientSecretRef: e.target.value })
                      }
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    <input
                      required
                      placeholder="MCPHub Audience (aud)"
                      value={providerForm.hubAudience}
                      onChange={(e) =>
                        setProviderForm({ ...providerForm, hubAudience: e.target.value })
                      }
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    <input
                      required
                      placeholder="Allowed Callers (azp, comma/space separated)"
                      value={callersText}
                      onChange={(e) => setCallersText(e.target.value)}
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    <input
                      required
                      placeholder="Inbound Scopes (space separated)"
                      value={inboundScopesText}
                      onChange={(e) => setInboundScopesText(e.target.value)}
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                  </div>
                  <div className="flex items-center justify-between pt-2">
                    <div className="inline-flex items-center gap-2 text-sm">
                      <Switch
                        id="federation-provider-enabled"
                        size="compact"
                        checked={providerForm.enabled}
                        onCheckedChange={(checked) =>
                          setProviderForm({ ...providerForm, enabled: checked })
                        }
                      />
                      <label htmlFor="federation-provider-enabled">Enabled</label>
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setShowProviderForm(false)}
                        className="px-3 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-700"
                      >
                        {t('eeFederation.actions.cancel')}
                      </button>
                      <button
                        type="submit"
                        className="px-3 py-1.5 text-sm rounded bg-blue-600 text-white hover:bg-blue-700"
                      >
                        {t('eeFederation.actions.save')}
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {providers.length === 0 ? (
                <p className="text-sm text-gray-500 py-8 text-center">
                  {t('eeFederation.providers.empty')}
                </p>
              ) : (
                <div className="space-y-3">
                  {providers.map((provider) => (
                    <div
                      key={provider.id}
                      className="rounded-lg border border-gray-200 dark:border-gray-800 p-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold">{provider.name}</span>
                          <span className="text-xs px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-800">
                            {provider.protocol === 'entra_obo'
                              ? t('eeFederation.providers.entraLabel')
                              : provider.protocol === 'casdoor_rfc8693'
                                ? t('eeFederation.providers.casdoorLabel')
                                : t('eeFederation.providers.keycloakLabel')}
                          </span>
                          <span
                            className={`text-xs px-2 py-0.5 rounded ${
                              provider.secretStatus.resolved
                                ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300'
                                : 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300'
                            }`}
                          >
                            {provider.secretStatus.resolved
                              ? t('eeFederation.providers.secretResolved')
                              : t('eeFederation.providers.secretMissing')}
                          </span>
                        </div>
                        <p className="text-xs text-gray-500 break-all">
                          Issuer: {provider.issuer} · Audience: {provider.hubAudience} · Ref:{' '}
                          <code>{provider.clientSecretRef}</code>
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleDiagnose(provider.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded border border-gray-300 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800"
                        >
                          <Stethoscope className="h-3.5 w-3.5" />
                          {t('eeFederation.providers.diagnose')}
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditProvider(provider)}
                          className="px-2.5 py-1.5 text-xs rounded border border-gray-300 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800"
                        >
                          {t('eeFederation.providers.edit')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteProvider(provider.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded border border-red-300 text-red-600 hover:bg-red-50 dark:border-red-900 dark:hover:bg-red-950/30"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {t('eeFederation.providers.delete')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {diagnostic && (
                <div className="rounded-lg border border-gray-200 dark:border-gray-800 p-4 space-y-2 bg-gray-50 dark:bg-gray-900/60">
                  <h3 className="text-sm font-semibold">Diagnostic Report</h3>
                  {diagnostic.checks.map((item) => (
                    <div key={item.check} className="flex items-start gap-2 text-xs">
                      {item.status === 'ok' && (
                        <CheckCircle2 className="h-4 w-4 text-green-600 shrink-0 mt-0.5" />
                      )}
                      {item.status === 'warn' && (
                        <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                      )}
                      {item.status === 'error' && (
                        <XCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
                      )}
                      <span>
                        <strong>{item.check}:</strong> {item.message}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'targets' && (
            <div className="space-y-4">
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={openCreateTarget}
                  disabled={providers.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" />
                  {t('eeFederation.targets.add')}
                </button>
              </div>

              {showTargetForm && (
                <form
                  onSubmit={(e) => void handleSaveTarget(e)}
                  className="rounded-lg border border-gray-200 dark:border-gray-800 p-4 space-y-3 bg-white dark:bg-gray-900"
                >
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <input
                      required
                      disabled={editingTargetServerId !== null}
                      placeholder="Stable Server ID (UUID)"
                      value={targetServerId}
                      onChange={(e) => setTargetServerId(e.target.value)}
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent disabled:opacity-60"
                    />
                    <Select
                      aria-label="Federation provider"
                      className="w-full"
                      value={targetForm.providerId}
                      onChange={(val) => setTargetForm({ ...targetForm, providerId: val })}
                      options={providers.map((p) => ({
                        value: p.id,
                        label: `${p.name} (${p.protocol})`,
                      }))}
                    />
                    <input
                      required
                      placeholder="Pinned Streamable HTTP URL (https://...)"
                      value={targetForm.expectedUrl}
                      onChange={(e) =>
                        setTargetForm({ ...targetForm, expectedUrl: e.target.value })
                      }
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    <input
                      required
                      placeholder="Target Audience (aud)"
                      value={targetForm.targetAudience}
                      onChange={(e) =>
                        setTargetForm({ ...targetForm, targetAudience: e.target.value })
                      }
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent"
                    />
                    <input
                      required
                      placeholder="Target Scopes (space separated)"
                      value={targetScopesText}
                      onChange={(e) => setTargetScopesText(e.target.value)}
                      className="px-3 py-2 text-sm rounded border border-gray-300 dark:border-gray-700 bg-transparent md:col-span-2"
                    />
                  </div>
                  <div className="flex items-center justify-between pt-2">
                    <div className="flex flex-wrap items-center gap-4">
                      <div className="inline-flex items-center gap-2 text-sm">
                        <Switch
                          id="federation-target-enabled"
                          size="compact"
                          checked={targetForm.enabled}
                          onCheckedChange={(checked) =>
                            setTargetForm({ ...targetForm, enabled: checked })
                          }
                        />
                        <label htmlFor="federation-target-enabled">
                          {t('eeFederation.targets.enabled')}
                        </label>
                      </div>
                      <div className="inline-flex items-center gap-2 text-sm">
                        <Switch
                          id="federation-target-exact-scopes"
                          size="compact"
                          checked={targetForm.requireExactDownstreamScopes}
                          onCheckedChange={(checked) =>
                            setTargetForm({
                              ...targetForm,
                              requireExactDownstreamScopes: checked,
                            })
                          }
                        />
                        <label htmlFor="federation-target-exact-scopes">
                          Require exact downstream scopes
                        </label>
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setShowTargetForm(false);
                          setEditingTargetServerId(null);
                        }}
                        className="px-3 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-700"
                      >
                        {t('eeFederation.actions.cancel')}
                      </button>
                      <button
                        type="submit"
                        className="px-3 py-1.5 text-sm rounded bg-blue-600 text-white hover:bg-blue-700"
                      >
                        {t('eeFederation.actions.save')}
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {targets.length === 0 ? (
                <p className="text-sm text-gray-500 py-8 text-center">
                  {t('eeFederation.targets.empty')}
                </p>
              ) : (
                <div className="space-y-3">
                  {targets.map((target) => (
                    <div
                      key={target.serverId}
                      className="rounded-lg border border-gray-200 dark:border-gray-800 p-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold">
                            {target.serverName ?? target.serverId}
                          </span>
                          <span
                            className={`text-xs px-2 py-0.5 rounded ${
                              target.enabled
                                ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300'
                                : 'bg-gray-200 text-gray-800 dark:bg-gray-800 dark:text-gray-300'
                            }`}
                          >
                            {target.enabled
                              ? t('eeFederation.targets.enabled')
                              : t('eeFederation.targets.paused')}
                          </span>
                          {target.urlDrift && (
                            <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                              <AlertTriangle className="h-3 w-3" />
                              {t('eeFederation.targets.urlDrift')}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-gray-500 break-all">
                          URL: {target.expectedUrl} · Audience: {target.targetAudience} · Scopes:{' '}
                          {target.targetScopes.join(' ')}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleToggleTargetEnabled(target)}
                          className="px-2.5 py-1.5 text-xs rounded border border-gray-300 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800"
                        >
                          {target.enabled
                            ? t('eeFederation.targets.pause')
                            : t('eeFederation.targets.resume')}
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditTarget(target)}
                          className="px-2.5 py-1.5 text-xs rounded border border-gray-300 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800"
                        >
                          {t('eeFederation.targets.edit')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteTarget(target.serverId)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded border border-red-300 text-red-600 hover:bg-red-50 dark:border-red-900 dark:hover:bg-red-950/30"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {t('eeFederation.targets.delete')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default IdentityFederationPage;
