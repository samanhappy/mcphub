import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Info } from 'lucide-react';
import type { ServerConfig, ServerFormData } from '@/types';
import { useRuntimeSettings } from '@/hooks/useSettingsData';
import { useToast } from '@/contexts/ToastContext';
import { updateServerStaging } from '@/services/toolService';
import {
  buildServerStagingPayload,
  isServerStagingDirty,
  SSH_STAGING_PINNED_SPEC,
  type StagingAdapterValue,
} from '@/utils/fileStaging';
import type { ServerType } from '../../utils/serverFormUi';
import { FieldLabel, FORM_CONTROL_CLASS, SectionCard } from './FormPrimitives';
import { Switch } from '@/components/ui/ToggleGroup';
import { Select } from '@/components/ui/Select';

interface RuntimeSectionProps {
  formData: ServerFormData;
  setFormData: React.Dispatch<React.SetStateAction<ServerFormData>>;
  serverType: ServerType;
  isAdmin: boolean;
  canUseStdio?: boolean;
  serverName?: string;
  initialStaging?: ServerConfig['staging'];
  onStagingSaved?: () => void;
  onOptionsChange: (
    field: 'timeout' | 'resetTimeoutOnProgress' | 'maxTotalTimeout' | 'maxBufferSize',
    value: number | boolean | undefined,
  ) => void;
  onFieldMutated: () => void;
}

export const RuntimeSection: React.FC<RuntimeSectionProps> = ({
  formData,
  setFormData,
  serverType,
  isAdmin,
  canUseStdio = true,
  serverName,
  initialStaging,
  onStagingSaved,
  onOptionsChange,
  onFieldMutated,
}) => {
  const { t } = useTranslation();
  const { fileStagingConfig } = useRuntimeSettings();
  const { showToast } = useToast();
  const [savedStaging, setSavedStaging] = useState<ServerConfig['staging']>(initialStaging);
  const [isSavingStaging, setIsSavingStaging] = useState(false);
  const [stagingError, setStagingError] = useState<string | null>(null);

  const initialStagingShared = Boolean(savedStaging?.shared);
  const stagingAdapter: StagingAdapterValue = formData.staging?.adapter ?? '';
  const stagingShared = Boolean(formData.staging?.shared);
  const cannotClearBecauseShared = !isAdmin && initialStagingShared;
  const hasCredentialSlots = Boolean(formData.credentialTemplate?.length);
  // Owners without allowStdioInstall cannot submit the full STDIO PUT form,
  // but PATCH /servers/:name/staging permits them to edit their server's adapter.
  const useStandaloneStagingSave = Boolean(serverName) && !canUseStdio;
  const stagingDirty = isServerStagingDirty(stagingAdapter, stagingShared, savedStaging, isAdmin);

  const handleStagingAdapterChange = (nextAdapter: StagingAdapterValue) => {
    setStagingError(null);
    if (!useStandaloneStagingSave) {
      onFieldMutated();
    }
    setFormData((prev) => {
      if (nextAdapter === '') {
        return { ...prev, staging: undefined };
      }
      const nextShared = isAdmin ? Boolean(prev.staging?.shared) : initialStagingShared;
      return {
        ...prev,
        staging: nextShared ? { adapter: nextAdapter, shared: true } : { adapter: nextAdapter },
      };
    });
  };

  const handleStagingSharedChange = (checked: boolean) => {
    setStagingError(null);
    if (!useStandaloneStagingSave) {
      onFieldMutated();
    }
    setFormData((prev) => {
      const adapter = prev.staging?.adapter;
      if (!adapter) return prev;
      return {
        ...prev,
        staging: checked ? { adapter, shared: true } : { adapter },
      };
    });
  };

  const handleStandaloneStagingReset = () => {
    setStagingError(null);
    setFormData((prev) => ({ ...prev, staging: savedStaging }));
  };

  const handleStandaloneStagingSave = async () => {
    if (!serverName || !stagingDirty || isSavingStaging) return;
    const payload = buildServerStagingPayload(stagingAdapter, stagingShared, savedStaging, isAdmin);
    if (Object.keys(payload).length === 0) return;

    setIsSavingStaging(true);
    setStagingError(null);
    try {
      const result = await updateServerStaging(serverName, payload);
      if (result.success) {
        const nextSaved = formData.staging?.adapter ? formData.staging : undefined;
        setSavedStaging(nextSaved);
        showToast(t('server.stagingSaveSuccess'), 'success');
        onStagingSaved?.();
      } else {
        setStagingError(result.error || t('server.stagingSaveFailed'));
      }
    } finally {
      setIsSavingStaging(false);
    }
  };

  return (
    <div className="space-y-4">
      <SectionCard title={t('server.requestOptions')}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {serverType === 'stdio' && (
            <div className="md:col-span-2">
              <FieldLabel htmlFor="maxBufferSize">{t('server.maxBufferSize')}</FieldLabel>
              <input
                type="number"
                id="maxBufferSize"
                value={formData.options?.maxBufferSize ?? ''}
                onChange={(e) => {
                  onFieldMutated();
                  onOptionsChange(
                    'maxBufferSize',
                    e.target.value === '' ? undefined : Number(e.target.value),
                  );
                }}
                className={`${FORM_CONTROL_CLASS} hub-mono`}
                placeholder="10485760"
                min="1"
                step="1"
              />
              <p className="text-xs text-[var(--hub-ink-3)] mt-1">
                {t('server.maxBufferSizeDescription')}
              </p>
            </div>
          )}

          <div>
            <FieldLabel htmlFor="timeout">{t('server.timeout')}</FieldLabel>
            <input
              type="number"
              id="timeout"
              value={formData.options?.timeout ?? ''}
              onChange={(e) => {
                onFieldMutated();
                onOptionsChange(
                  'timeout',
                  e.target.value === '' ? undefined : parseInt(e.target.value, 10),
                );
              }}
              onBlur={() => {
                if (
                  formData.options?.timeout === undefined ||
                  Number.isNaN(formData.options.timeout)
                ) {
                  onOptionsChange('timeout', 60000);
                }
              }}
              className={`${FORM_CONTROL_CLASS} hub-mono`}
              placeholder="60000"
              min="1000"
            />
            <p className="text-xs text-[var(--hub-ink-3)] mt-1">{t('server.timeoutDescription')}</p>
          </div>

          <div>
            <FieldLabel htmlFor="maxTotalTimeout">{t('server.maxTotalTimeout')}</FieldLabel>
            <input
              type="number"
              id="maxTotalTimeout"
              value={formData.options?.maxTotalTimeout ?? ''}
              onChange={(e) => {
                onFieldMutated();
                onOptionsChange(
                  'maxTotalTimeout',
                  e.target.value === '' ? undefined : parseInt(e.target.value, 10),
                );
              }}
              className={`${FORM_CONTROL_CLASS} hub-mono`}
              placeholder={t('server.optionalPlaceholder', 'Optional')}
              min="1000"
            />
            <p className="text-xs text-[var(--hub-ink-3)] mt-1">
              {t('server.maxTotalTimeoutDescription')}
            </p>
          </div>
        </div>

        <div className="pt-3 border-t border-[var(--hub-line-2)]">
          <div className="flex items-start justify-between gap-4">
            <label htmlFor="resetTimeoutOnProgress" className="min-w-0 flex-1 cursor-pointer">
              <span className="text-[13px] font-medium text-[var(--hub-ink)] block">
                {t('server.resetTimeoutOnProgress')}
              </span>
              <span className="text-xs text-[var(--hub-ink-3)] block mt-0.5">
                {t('server.resetTimeoutOnProgressDescription')}
              </span>
            </label>
            <Switch
              id="resetTimeoutOnProgress"
              size="compact"
              className="mt-0.5 shrink-0"
              checked={formData.options?.resetTimeoutOnProgress ?? true}
              onCheckedChange={(checked) => {
                onFieldMutated();
                onOptionsChange('resetTimeoutOnProgress', checked);
              }}
            />
          </div>
        </div>
      </SectionCard>

      {(serverType === 'sse' || serverType === 'streamable-http') && (
        <SectionCard
          title={t('server.keepAlive', 'Connection Health')}
          description={t(
            'server.keepAliveDescription',
            'Run periodic health checks. Disconnected remote servers always reconnect automatically with backoff.',
          )}
        >
          <div className="flex items-center justify-between gap-4">
            <label
              htmlFor="enableKeepAlive"
              className="min-w-0 flex-1 cursor-pointer text-[13px] font-medium text-[var(--hub-ink)]"
            >
              {t('server.enableKeepAlive', 'Enable Health Checks')}
            </label>
            <Switch
              id="enableKeepAlive"
              size="compact"
              className="shrink-0"
              checked={formData.keepAlive?.enabled || false}
              onCheckedChange={(checked) => {
                onFieldMutated();
                setFormData((prev) => ({
                  ...prev,
                  keepAlive: {
                    ...prev.keepAlive,
                    enabled: checked,
                  },
                }));
              }}
            />
          </div>

          {formData.keepAlive?.enabled && (
            <div className="pt-2">
              <FieldLabel htmlFor="keepAliveInterval">
                {t('server.keepAliveInterval', 'Check interval (ms)')}
              </FieldLabel>
              <input
                type="number"
                id="keepAliveInterval"
                value={formData.keepAlive?.interval ?? ''}
                onChange={(e) => {
                  onFieldMutated();
                  setFormData((prev) => ({
                    ...prev,
                    keepAlive: {
                      ...prev.keepAlive,
                      interval: e.target.value === '' ? undefined : parseInt(e.target.value, 10),
                    },
                  }));
                }}
                onBlur={() => {
                  if (
                    formData.keepAlive?.interval === undefined ||
                    Number.isNaN(formData.keepAlive.interval)
                  ) {
                    setFormData((prev) => ({
                      ...prev,
                      keepAlive: { ...prev.keepAlive, interval: 60000 },
                    }));
                  }
                }}
                className={`${FORM_CONTROL_CLASS} hub-mono max-w-[220px]`}
                placeholder="60000"
                min="5000"
              />
              <p className="text-xs text-[var(--hub-ink-3)] mt-1">
                {t(
                  'server.keepAliveIntervalDescription',
                  'Time between health checks in milliseconds (default: 60000ms = 1 minute)',
                )}
              </p>
            </div>
          )}
        </SectionCard>
      )}

      <SectionCard title={t('server.sessionLifecycle', 'Session & Lifecycle')}>
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <label htmlFor="perSessionClient" className="min-w-0 flex-1 cursor-pointer">
              <span className="text-[13px] font-medium text-[var(--hub-ink)] block">
                {t('server.perSessionClient', 'Per-Session Client Isolation')}
              </span>
              <span className="text-xs text-[var(--hub-ink-3)] block mt-0.5">
                {t(
                  'server.perSessionClientDescription',
                  'Create a dedicated upstream connection per session instead of sharing one across all sessions. Enable for stateful servers like Playwright. Increases upstream connections with concurrent sessions.',
                )}
              </span>
            </label>
            <Switch
              id="perSessionClient"
              size="compact"
              className="mt-0.5 shrink-0"
              checked={formData.perSessionClient || false}
              onCheckedChange={(checked) => {
                onFieldMutated();
                setFormData((prev) => ({
                  ...prev,
                  perSessionClient: checked,
                }));
              }}
            />
          </div>

          {(serverType === 'stdio' || serverType === 'streamable-http') && (
            <div>
              <div className="mb-4 flex items-start justify-between gap-4">
                <label htmlFor="proxySkills" className="min-w-0 flex-1 cursor-pointer">
                  <span className="block text-[13px] font-medium text-[var(--hub-ink)]">
                    {t('server.proxySkills')}
                  </span>
                  <span className="mt-0.5 block text-xs text-[var(--hub-ink-3)]">
                    {t('server.proxySkillsDescription')}
                  </span>
                </label>
                <Switch
                  id="proxySkills"
                  size="compact"
                  className="mt-0.5 shrink-0"
                  checked={formData.proxySkills !== false}
                  onCheckedChange={(proxySkills) => {
                    onFieldMutated();
                    setFormData((prev) => ({ ...prev, proxySkills }));
                  }}
                />
              </div>
            </div>
          )}
          {(serverType === 'stdio' || serverType === 'streamable-http') && (
            <div>
              <FieldLabel htmlFor="protocolNegotiation">
                {t('server.protocolNegotiation')}
              </FieldLabel>
              <Select
                id="protocolNegotiation"
                className="w-full"
                value={formData.protocolNegotiation ?? ''}
                aria-describedby="protocolNegotiationDescription"
                onChange={(nextValue) => {
                  onFieldMutated();
                  setFormData((prev) => ({
                    ...prev,
                    protocolNegotiation:
                      nextValue === 'auto' || nextValue === 'legacy' ? nextValue : undefined,
                  }));
                }}
                options={[
                  { value: '', label: t('common.default') },
                  { value: 'auto', label: t('server.protocolNegotiationAuto') },
                  { value: 'legacy', label: t('server.protocolNegotiationLegacy') },
                ]}
              />
              <p
                id="protocolNegotiationDescription"
                className="text-xs text-[var(--hub-ink-3)] mt-1"
              >
                {t('server.protocolNegotiationDescription')}
              </p>
            </div>
          )}

          {serverType === 'stdio' && (
            <div className="pt-3 border-t border-[var(--hub-line-2)] space-y-3">
              <div className="flex items-start justify-between gap-4">
                <label htmlFor="startOnDemand" className="min-w-0 flex-1 cursor-pointer">
                  <span className="text-[13px] font-medium text-[var(--hub-ink)] block">
                    {t('server.startOnDemand', 'Start On Demand')}
                  </span>
                  <span className="text-xs text-[var(--hub-ink-3)] block mt-0.5">
                    {t(
                      'server.startOnDemandDescription',
                      'Skip startup connect and spawn this server only when a tool call arrives. The process is shut down automatically after the idle timeout, then restarted on the next call. Reduces persistent memory usage for rarely-used servers.',
                    )}
                  </span>
                </label>
                <Switch
                  id="startOnDemand"
                  size="compact"
                  className="mt-0.5 shrink-0"
                  checked={formData.startOnDemand || false}
                  onCheckedChange={(checked) => {
                    onFieldMutated();
                    setFormData((prev) => ({
                      ...prev,
                      startOnDemand: checked,
                    }));
                  }}
                />
              </div>

              {(formData.startOnDemand || Boolean(formData.credentialTemplate?.length)) && (
                <div className="pl-6">
                  <FieldLabel htmlFor="idleTimeoutMs">
                    {t('server.idleTimeoutMs', 'Idle shutdown timeout (ms)')}
                  </FieldLabel>
                  <input
                    type="number"
                    id="idleTimeoutMs"
                    min={10000}
                    step={1000}
                    value={formData.idleTimeoutMs ?? ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setFormData((prev) => ({
                        ...prev,
                        idleTimeoutMs: e.target.value === '' ? undefined : Number(e.target.value),
                      }));
                    }}
                    onBlur={() => {
                      if (
                        formData.idleTimeoutMs === undefined ||
                        Number.isNaN(formData.idleTimeoutMs)
                      ) {
                        setFormData((prev) => ({ ...prev, idleTimeoutMs: 300000 }));
                      }
                    }}
                    className={`${FORM_CONTROL_CLASS} hub-mono max-w-[220px]`}
                  />
                  <p className="text-xs text-[var(--hub-ink-3)] mt-1">
                    {t(
                      'server.idleTimeoutMsDescription',
                      'Shut down the process after this many milliseconds with no tool calls. Default: 300000 (5 minutes).',
                    )}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      </SectionCard>

      {serverType === 'stdio' && (
        <SectionCard
          title={t('server.stagingTitle')}
          action={
            useStandaloneStagingSave ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="hub-btn sm"
                  disabled={!stagingDirty || isSavingStaging}
                  onClick={handleStandaloneStagingReset}
                >
                  {t('common.reset')}
                </button>
                <button
                  type="button"
                  className="hub-btn primary sm"
                  disabled={!stagingDirty || isSavingStaging}
                  onClick={() => void handleStandaloneStagingSave()}
                >
                  {isSavingStaging ? t('common.saving') : t('common.save')}
                </button>
              </div>
            ) : undefined
          }
        >
          {isAdmin && !fileStagingConfig.enabled && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
              style={{
                background: 'var(--hub-bg-2)',
                borderColor: 'var(--hub-line)',
                color: 'var(--hub-ink-2)',
              }}
            >
              <span>{t('server.stagingGlobalDisabledBanner')}</span>
              <Link
                to="/settings?category=intelligence&section=file-staging"
                className="font-medium underline"
                style={{ color: 'var(--hub-accent)' }}
              >
                {t('server.stagingOpenGlobalSettings')}
              </Link>
            </div>
          )}

          <div className="space-y-4">
            <div>
              <FieldLabel htmlFor="stagingAdapter">{t('server.stagingAdapterLabel')}</FieldLabel>
              <Select
                id="stagingAdapter"
                value={stagingAdapter}
                disabled={isSavingStaging}
                onChange={(nextValue) =>
                  handleStagingAdapterChange(nextValue as StagingAdapterValue)
                }
                className="w-full max-w-[240px]"
                aria-describedby={stagingAdapter === 'ssh' ? 'stagingSshPinHint' : undefined}
                options={[
                  {
                    value: '',
                    label: t('server.stagingAdapterNone'),
                    disabled: cannotClearBecauseShared,
                  },
                  { value: 'ssh', label: t('server.stagingAdapterSsh') },
                ]}
              />
            </div>

            {isAdmin ? (
              <div className="flex items-start justify-between gap-4">
                <label
                  htmlFor="stagingShared"
                  className="min-w-0 flex-1"
                  style={{
                    cursor: stagingAdapter ? 'pointer' : 'not-allowed',
                    color: stagingAdapter ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
                  }}
                >
                  <span className="text-[13px] font-medium block">
                    {t('server.stagingSharedLabel')}
                  </span>
                </label>
                <Switch
                  id="stagingShared"
                  size="compact"
                  className="mt-0.5 shrink-0"
                  checked={stagingShared}
                  disabled={!stagingAdapter}
                  onCheckedChange={handleStagingSharedChange}
                />
              </div>
            ) : (
              <p className="text-xs text-[var(--hub-ink-3)]">
                {initialStagingShared
                  ? t('server.stagingSharedReadOnlyHint')
                  : t('server.stagingSharedAdminOnly')}
              </p>
            )}

            {stagingAdapter === 'ssh' && (
              <div
                id="stagingSshPinHint"
                role="note"
                className="flex items-start gap-2 rounded-md border px-3 py-2 text-xs"
                style={{
                  borderColor: 'var(--hub-line)',
                  color: 'var(--hub-ink-2)',
                  background: 'var(--hub-bg-2)',
                }}
              >
                <Info
                  size={14}
                  className="mt-0.5 flex-shrink-0"
                  style={{ color: 'var(--hub-ink-3)' }}
                />
                <span>
                  {t('server.stagingSshPinRequirement', {
                    packageSpec: SSH_STAGING_PINNED_SPEC,
                  })}
                </span>
              </div>
            )}

            {isAdmin && stagingShared && !hasCredentialSlots && (
              <p className="text-xs" style={{ color: 'var(--hub-warn)' }}>
                {t('server.stagingSharedCredentialSlotsHint')}
              </p>
            )}

            {stagingError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border px-3 py-2 text-xs"
                style={{
                  borderColor: 'var(--hub-err)',
                  color: 'var(--hub-err)',
                  background: 'var(--hub-bg-2)',
                }}
              >
                <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
                <span>{stagingError}</span>
              </div>
            )}
          </div>
        </SectionCard>
      )}
    </div>
  );
};
