import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText } from 'lucide-react';
import { PermissionChecker } from '@/components/PermissionChecker';
import { PERMISSIONS } from '@/constants/permissions';
import { useRuntimeSettings, useSettingsActions } from '@/hooks/useSettingsData';
import { useSettingsDraft } from '@/hooks/useSettingsDraft';
import type { ToolResultCompressionStrategy } from '@/contexts/settingsTypes';
import {
  SettingsCard,
  SettingsRow,
  SettingsSaveBar,
  SettingsStatusBadge,
  SettingsToggleRow,
  settingsInputClass,
} from './SettingsPrimitives';
import { Select } from '@/components/ui/Select';

interface ToolResultCompressionSectionProps {
  highlightedSection?: string | null;
  onDirtyChange?: (sectionId: string, dirty: boolean) => void;
}

export const ToolResultCompressionSection: React.FC<ToolResultCompressionSectionProps> = ({
  highlightedSection,
  onDirtyChange,
}) => {
  const { t } = useTranslation();
  const { toolResultCompressionConfig, initialLoading } = useRuntimeSettings();
  const {
    isSectionSaving,
    updateToolResultCompressionConfig,
    updateToolResultCompressionConfigBatch,
  } = useSettingsActions();
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const remoteForm = useMemo(
    () => ({
      minTokens: String(toolResultCompressionConfig.minTokens || 2000),
      maxOutputTokens: String(toolResultCompressionConfig.maxOutputTokens || 1200),
      strategy: (toolResultCompressionConfig.strategy || 'auto') as ToolResultCompressionStrategy,
      binaryPayloadMaxTokens: String(toolResultCompressionConfig.binaryPayloadMaxTokens || 25000),
      excludedServers: (toolResultCompressionConfig.excludedServers || []).join(', '),
    }),
    [toolResultCompressionConfig],
  );

  const draft = useSettingsDraft(remoteForm);
  const saving = isSectionSaving('toolResultCompression');
  const busy = initialLoading || saving;

  useEffect(() => {
    onDirtyChange?.('tool-compression', draft.dirty);
    return () => onDirtyChange?.('tool-compression', false);
  }, [draft.dirty, onDirtyChange]);

  const setField = <K extends keyof typeof remoteForm>(key: K, value: (typeof remoteForm)[K]) => {
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    draft.setField(key, value);
  };

  const handleSave = async () => {
    const errors: Record<string, string> = {};
    const parsedMin = Number(draft.values.minTokens);
    const parsedMax = Number(draft.values.maxOutputTokens);
    const parsedBinaryMax = Number(draft.values.binaryPayloadMaxTokens);

    if (!Number.isFinite(parsedMin) || parsedMin <= 0) {
      errors.minTokens = t('settings.validationPositiveInteger', {
        field: t('settings.toolResultCompressionMinTokens') || 'Minimum tokens',
      });
    }
    if (!Number.isFinite(parsedMax) || parsedMax <= 0) {
      errors.maxOutputTokens = t('settings.validationPositiveInteger', {
        field: t('settings.toolResultCompressionMaxOutputTokens') || 'Output token budget',
      });
    }

    if (!Number.isFinite(parsedBinaryMax) || parsedBinaryMax < 1) {
      errors.binaryPayloadMaxTokens = t('settings.validationPositiveInteger', {
        field: t('settings.toolResultCompressionBinaryPayloadMaxTokens') || 'Binary payload limit',
      });
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    setFieldErrors({});
    const updates: Partial<typeof toolResultCompressionConfig> = {};
    const minTokens = Math.floor(parsedMin);
    const maxOutputTokens = Math.floor(parsedMax);

    if (minTokens !== toolResultCompressionConfig.minTokens) {
      updates.minTokens = minTokens;
    }
    if (maxOutputTokens !== toolResultCompressionConfig.maxOutputTokens) {
      updates.maxOutputTokens = maxOutputTokens;
    }
    if (draft.values.strategy !== toolResultCompressionConfig.strategy) {
      updates.strategy = draft.values.strategy;
    }
    const binaryPayloadMaxTokens = Math.floor(parsedBinaryMax);
    if (binaryPayloadMaxTokens !== toolResultCompressionConfig.binaryPayloadMaxTokens) {
      updates.binaryPayloadMaxTokens = binaryPayloadMaxTokens;
    }
    const excludedServers = Array.from(
      new Set(
        draft.values.excludedServers
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean),
      ),
    );
    if (excludedServers.join('\n') !== (toolResultCompressionConfig.excludedServers || []).join('\n')) {
      updates.excludedServers = excludedServers;
    }

    if (Object.keys(updates).length === 0) {
      draft.discard();
      return;
    }

    const ok = await updateToolResultCompressionConfigBatch(updates);
    if (ok) {
      draft.discard();
    }
  };

  return (
    <PermissionChecker permissions={PERMISSIONS.SETTINGS_SMART_ROUTING}>
      <SettingsCard
        id="tool-compression"
        title={t('settings.toolResultCompressionTitle') || 'Tool Result Compression'}
        description={t('settings.toolResultCompressionDescription')}
        icon={<FileText size={15} />}
        badge={<SettingsStatusBadge active={toolResultCompressionConfig.enabled} />}
        dirty={draft.dirty}
        highlighted={highlightedSection === 'tool-compression'}
      >
        <SettingsToggleRow
          id="tool-compression-enabled"
          label={t('settings.toolResultCompressionEnable') || 'Enable compression'}
          description={t('settings.toolResultCompressionDescription')}
          checked={toolResultCompressionConfig.enabled}
          disabled={busy}
          onCheckedChange={(checked) =>
            void updateToolResultCompressionConfig('enabled', checked)
          }
        />

        <SettingsRow
          htmlFor="tool-compression-strategy"
          label={t('settings.toolResultCompressionStrategy') || 'Strategy'}
          description={t('settings.toolResultCompressionStrategyDescription')}
        >
          <Select
            id="tool-compression-strategy"
            className="w-full"
            value={draft.values.strategy}
            onChange={(nextValue) =>
              setField('strategy', nextValue as ToolResultCompressionStrategy)
            }
            disabled={busy}
            options={[
              { value: 'auto', label: t('settings.toolResultCompressionAuto') },
              { value: 'json', label: 'JSON' },
              { value: 'log', label: t('settings.toolResultCompressionLog') },
              { value: 'search', label: t('settings.toolResultCompressionSearch') },
              { value: 'diff', label: t('settings.toolResultCompressionDiff') },
              { value: 'text', label: t('settings.toolResultCompressionText') },
            ]}
          />
        </SettingsRow>

        <div className="grid gap-3 md:grid-cols-2">
          <SettingsRow
            htmlFor="tool-compression-min-tokens"
            label={t('settings.toolResultCompressionMinTokens') || 'Minimum tokens'}
            description={t('settings.toolResultCompressionMinTokensDescription')}
            error={fieldErrors.minTokens}
          >
            <input
              id="tool-compression-min-tokens"
              type="number"
              min="1"
              value={draft.values.minTokens}
              onChange={(e) => setField('minTokens', e.target.value)}
              className={settingsInputClass}
              disabled={busy}
            />
          </SettingsRow>

          <SettingsRow
            htmlFor="tool-compression-max-tokens"
            label={t('settings.toolResultCompressionMaxOutputTokens') || 'Output token budget'}
            description={t('settings.toolResultCompressionMaxOutputTokensDescription')}
            error={fieldErrors.maxOutputTokens}
          >
            <input
              id="tool-compression-max-tokens"
              type="number"
              min="1"
              value={draft.values.maxOutputTokens}
              onChange={(e) => setField('maxOutputTokens', e.target.value)}
              className={settingsInputClass}
              disabled={busy}
            />
          </SettingsRow>
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <SettingsRow
            htmlFor="tool-compression-binary-max-tokens"
            label={
              t('settings.toolResultCompressionBinaryPayloadMaxTokens') || 'Binary payload limit'
            }
            description={t('settings.toolResultCompressionBinaryPayloadMaxTokensDescription')}
            error={fieldErrors.binaryPayloadMaxTokens}
          >
            <input
              id="tool-compression-binary-max-tokens"
              type="number"
              min="1"
              value={draft.values.binaryPayloadMaxTokens}
              onChange={(e) => setField('binaryPayloadMaxTokens', e.target.value)}
              className={settingsInputClass}
              disabled={busy}
            />
          </SettingsRow>

          <SettingsRow
            htmlFor="tool-compression-excluded-servers"
            label={t('settings.toolResultCompressionExcludedServers') || 'Excluded servers'}
            description={t('settings.toolResultCompressionExcludedServersDescription')}
          >
            <input
              id="tool-compression-excluded-servers"
              type="text"
              value={draft.values.excludedServers}
              onChange={(e) => setField('excludedServers', e.target.value)}
              placeholder="server-a, server-b"
              className={settingsInputClass}
              disabled={busy}
            />
          </SettingsRow>
        </div>

        <SettingsSaveBar
          dirty={draft.dirty}
          saving={saving}
          disabled={initialLoading}
          onSave={handleSave}
          onDiscard={() => {
            setFieldErrors({});
            draft.discard();
          }}
        />
      </SettingsCard>
    </PermissionChecker>
  );
};

export default ToolResultCompressionSection;
