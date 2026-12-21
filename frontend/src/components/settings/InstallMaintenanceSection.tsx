import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, Download, FileDown, Package, RefreshCw } from 'lucide-react';
import { PermissionChecker } from '@/components/PermissionChecker';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { Select } from '@/components/ui/Select';
import { PERMISSIONS } from '@/constants/permissions';
import { useToast } from '@/contexts/ToastContext';
import { useRuntimeSettings, useSettingsActions } from '@/hooks/useSettingsData';
import { useSettingsDraft } from '@/hooks/useSettingsDraft';
import { apiPost } from '@/utils/fetchInterceptor';
import { copyText } from '@/utils/clipboard';
import {
  SettingsCard,
  SettingsRow,
  SettingsSaveBar,
  SettingsToggleRow,
  settingsInputClass,
} from './SettingsPrimitives';

interface InstallMaintenanceSectionProps {
  highlightedSection?: string | null;
  onDirtyChange?: (sectionId: string, dirty: boolean) => void;
}

export const InstallMaintenanceSection: React.FC<InstallMaintenanceSectionProps> = ({
  highlightedSection,
  onDirtyChange,
}) => {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const {
    installConfig,
    skillImportProxy,
    gitMarketplaceProxy,
    allowUserSkillImport,
    initialLoading,
  } = useRuntimeSettings();
  const {
    isSectionSaving,
    updateInstallConfigBatch,
    exportMCPSettings,
  } = useSettingsActions();

  const [isClearingCache, setIsClearingCache] = useState(false);
  const [showClearCacheDialog, setShowClearCacheDialog] = useState(false);
  const [exportOpen, setExportOpen] = useState(highlightedSection === 'export-config');
  const [mcpSettingsJson, setMcpSettingsJson] = useState('');
  const [copiedConfig, setCopiedConfig] = useState(false);

  const remoteInstall = useMemo(() => {
    const customProxy = skillImportProxy !== 'direct' && skillImportProxy !== 'server';
    const customGitProxy = gitMarketplaceProxy !== 'direct' && gitMarketplaceProxy !== 'server';
    const explicitBaseUrl = installConfig.baseUrlConfigured === false ? '' : installConfig.baseUrl || '';
    return {
      baseUrl: explicitBaseUrl,
      pythonIndexUrl: installConfig.pythonIndexUrl || '',
      npmRegistry: installConfig.npmRegistry || '',
      skillProxyMode: customProxy ? 'custom' : skillImportProxy || 'server',
      skillProxyAddress: customProxy ? skillImportProxy : '',
      gitProxyMode: customGitProxy ? 'custom' : gitMarketplaceProxy || 'server',
      gitProxyAddress: customGitProxy ? gitMarketplaceProxy : '',
      allowUserSkillImport,
    };
  }, [installConfig, skillImportProxy, gitMarketplaceProxy, allowUserSkillImport]);

  const installDraft = useSettingsDraft(remoteInstall);

  useEffect(() => {
    onDirtyChange?.('install-config', installDraft.dirty);
    return () => onDirtyChange?.('install-config', false);
  }, [installDraft.dirty, onDirtyChange]);

  useEffect(() => {
    if (highlightedSection === 'export-config') {
      setExportOpen(true);
    }
  }, [highlightedSection]);

  const fetchMcpSettings = async () => {
    try {
      const result = (await exportMCPSettings()) as { data?: unknown } | undefined;
      if (result && 'data' in result) {
        setMcpSettingsJson(JSON.stringify(result.data, null, 2));
      }
    } catch (error) {
      console.error('Error fetching MCP settings:', error);
      showToast(t('settings.exportError') || 'Failed to fetch settings', 'error');
    }
  };

  useEffect(() => {
    if (exportOpen && !mcpSettingsJson) {
      void fetchMcpSettings();
    }
  }, [exportOpen]);

  const savingInstall = isSectionSaving('install');
  const exporting = isSectionSaving('exportConfig');
  const installBusy = initialLoading || savingInstall;

  const handleSaveInstall = async () => {
    const updates: Partial<{
      baseUrl: string;
      pythonIndexUrl: string;
      npmRegistry: string;
      skillImportProxy: string;
      gitMarketplaceProxy: string;
      allowUserSkillImport: boolean;
    }> = {};

    if ('baseUrl' in installDraft.dirtyFields) {
      updates.baseUrl = installDraft.values.baseUrl;
    }
    if ('pythonIndexUrl' in installDraft.dirtyFields) {
      updates.pythonIndexUrl = installDraft.values.pythonIndexUrl;
    }
    if ('npmRegistry' in installDraft.dirtyFields) {
      updates.npmRegistry = installDraft.values.npmRegistry;
    }
    if (
      'skillProxyMode' in installDraft.dirtyFields ||
      'skillProxyAddress' in installDraft.dirtyFields
    ) {
      updates.skillImportProxy =
        installDraft.values.skillProxyMode === 'custom'
          ? installDraft.values.skillProxyAddress.trim()
          : installDraft.values.skillProxyMode;
    }
    if (
      'gitProxyMode' in installDraft.dirtyFields ||
      'gitProxyAddress' in installDraft.dirtyFields
    ) {
      updates.gitMarketplaceProxy =
        installDraft.values.gitProxyMode === 'custom'
          ? installDraft.values.gitProxyAddress.trim()
          : installDraft.values.gitProxyMode;
    }
    if ('allowUserSkillImport' in installDraft.dirtyFields) {
      updates.allowUserSkillImport = installDraft.values.allowUserSkillImport;
    }

    if (Object.keys(updates).length === 0) {
      installDraft.discard();
      return;
    }

    const ok = await updateInstallConfigBatch(updates);
    if (ok) {
      installDraft.discard();
    }
  };

  const handleClearCache = async () => {
    setIsClearingCache(true);
    try {
      const result = await apiPost<{
        success: boolean;
        message?: string;
        results?: Record<string, { status: string; message?: string }>;
      }>('/cache/clear', {});

      if (!result || !result.success) {
        showToast(
          result?.message || t('settings.clearCacheError') || 'Failed to clear cache',
          'error',
        );
        return;
      }

      const results = result.results || {};
      const parts: string[] = [];
      for (const [runner, info] of Object.entries(results)) {
        if (info.status === 'cleared') {
          parts.push(`${runner}: ✓`);
        } else if (info.status === 'skipped') {
          parts.push(`${runner}: ${t('settings.clearCacheSkipped') || 'skipped'}`);
        } else {
          parts.push(`${runner}: ✗ ${info.message || ''}`);
        }
      }

      const summary = parts.length > 0 ? parts.join(', ') : t('settings.clearCacheSuccess');
      showToast(summary, 'success');
    } catch (err) {
      console.error('Failed to clear cache:', err);
      showToast(t('settings.clearCacheError') || 'Failed to clear cache', 'error');
    } finally {
      setIsClearingCache(false);
    }
  };

  const handleCopyConfig = async () => {
    if (!mcpSettingsJson) return;
    const ok = await copyText(mcpSettingsJson);
    if (ok) {
      setCopiedConfig(true);
      showToast(t('common.copySuccess') || 'Copied to clipboard', 'success');
      setTimeout(() => setCopiedConfig(false), 2000);
    } else {
      showToast(t('common.copyFailed') || 'Copy failed', 'error');
    }
  };

  const handleDownloadConfig = () => {
    if (!mcpSettingsJson) return;
    const blob = new Blob([mcpSettingsJson], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'mcp_settings.json';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast(t('settings.exportSuccess') || 'Settings exported successfully', 'success');
  };

  return (
    <div className="space-y-4">
      <PermissionChecker permissions={PERMISSIONS.SETTINGS_INSTALL_CONFIG}>
        <SettingsCard
          id="install-config"
          title={t('settings.installConfig')}
          description={t('settings.installConfigDescription')}
          icon={<Package size={15} />}
          dirty={installDraft.dirty}
          highlighted={highlightedSection === 'install-config'}
        >
          <SettingsRow
            htmlFor="install-base-url"
            label={t('settings.baseUrl')}
            description={
              installConfig.baseUrlConfigured === false
                ? t('settings.baseUrlInferredHint')
                : t('settings.baseUrlDescription')
            }
          >
            <input
              id="install-base-url"
              type="text"
              value={installDraft.values.baseUrl}
              onChange={(e) => installDraft.setField('baseUrl', e.target.value)}
              placeholder={
                installConfig.baseUrlConfigured === false && installConfig.baseUrl
                  ? installConfig.baseUrl
                  : t('settings.baseUrlPlaceholder')
              }
              className={`${settingsInputClass} mono`}
              disabled={installBusy}
            />
          </SettingsRow>

          <div className="grid gap-3 md:grid-cols-2">
            <SettingsRow
              htmlFor="install-python-index"
              label={t('settings.pythonIndexUrl')}
              description={t('settings.pythonIndexUrlDescription')}
            >
              <input
                id="install-python-index"
                type="text"
                value={installDraft.values.pythonIndexUrl}
                onChange={(e) => installDraft.setField('pythonIndexUrl', e.target.value)}
                placeholder={t('settings.pythonIndexUrlPlaceholder')}
                className={`${settingsInputClass} mono`}
                disabled={installBusy}
              />
            </SettingsRow>

            <SettingsRow
              htmlFor="install-npm-registry"
              label={t('settings.npmRegistry')}
              description={t('settings.npmRegistryDescription')}
            >
              <input
                id="install-npm-registry"
                type="text"
                value={installDraft.values.npmRegistry}
                onChange={(e) => installDraft.setField('npmRegistry', e.target.value)}
                placeholder={t('settings.npmRegistryPlaceholder')}
                className={`${settingsInputClass} mono`}
                disabled={installBusy}
              />
            </SettingsRow>
          </div>

          <SettingsRow
            htmlFor="install-skill-proxy-mode"
            label={t('skills.proxySettings')}
            description={t('skills.proxyHelp')}
          >
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Select
                id="install-skill-proxy-mode"
                className="w-full"
                value={installDraft.values.skillProxyMode}
                onChange={(nextValue) => installDraft.setField('skillProxyMode', nextValue)}
                disabled={installBusy}
                options={[
                  { value: 'server', label: t('skills.proxyServer') },
                  { value: 'direct', label: t('skills.proxyDirect') },
                  { value: 'custom', label: t('skills.proxyCustom') },
                ]}
              />
              {installDraft.values.skillProxyMode === 'custom' && (
                <input
                  type="url"
                  value={installDraft.values.skillProxyAddress}
                  onChange={(e) => installDraft.setField('skillProxyAddress', e.target.value)}
                  placeholder="http://127.0.0.1:7890"
                  className={`${settingsInputClass} mono`}
                  disabled={installBusy}
                />
              )}
            </div>
          </SettingsRow>

          <SettingsRow
            htmlFor="install-git-proxy-mode"
            label={t('clientConfig.gitProxySettings')}
            description={t('clientConfig.gitProxyHelp')}
          >
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Select
                id="install-git-proxy-mode"
                className="w-full"
                value={installDraft.values.gitProxyMode}
                onChange={(nextValue) => installDraft.setField('gitProxyMode', nextValue)}
                disabled={installBusy}
                options={[
                  { value: 'server', label: t('skills.proxyServer') },
                  { value: 'direct', label: t('skills.proxyDirect') },
                  { value: 'custom', label: t('skills.proxyCustom') },
                ]}
              />
              {installDraft.values.gitProxyMode === 'custom' && (
                <input
                  type="url"
                  value={installDraft.values.gitProxyAddress}
                  onChange={(e) => installDraft.setField('gitProxyAddress', e.target.value)}
                  placeholder="http://127.0.0.1:7890"
                  className={`${settingsInputClass} mono`}
                  disabled={installBusy}
                />
              )}
            </div>
          </SettingsRow>

          <SettingsToggleRow
            id="install-allow-user-skill-import"
            label={t('skills.allowUserImport')}
            description={t('skills.allowUserImportHelp')}
            checked={installDraft.values.allowUserSkillImport}
            disabled={installBusy}
            onCheckedChange={(checked) => installDraft.setField('allowUserSkillImport', checked)}
          />

          <SettingsSaveBar
            dirty={installDraft.dirty}
            saving={savingInstall}
            disabled={initialLoading}
            onSave={handleSaveInstall}
            onDiscard={installDraft.discard}
          />

          <SettingsRow
            label={t('settings.clearCache')}
            description={t('settings.clearCacheDescription')}
          >
            <button
              type="button"
              onClick={() => setShowClearCacheDialog(true)}
              disabled={isClearingCache}
              className="hub-btn"
            >
              <RefreshCw size={14} className={isClearingCache ? 'animate-spin' : ''} />
              {isClearingCache
                ? t('settings.clearingCache') || 'Clearing...'
                : t('settings.clearCache')}
            </button>
          </SettingsRow>
        </SettingsCard>
      </PermissionChecker>


      <PermissionChecker permissions={PERMISSIONS.SETTINGS_EXPORT_CONFIG}>
        <SettingsCard
          id="export-config"
          title={t('settings.exportMcpSettings')}
          description={t('settings.mcpSettingsJsonDescription')}
          icon={<FileDown size={15} />}
          open={exportOpen}
          onOpenChange={setExportOpen}
          highlighted={highlightedSection === 'export-config'}
        >
          <SettingsRow
            label={t('settings.mcpSettingsJson')}
            description={t('settings.mcpSettingsJsonDescription')}
          >
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopyConfig}
                  disabled={!mcpSettingsJson || exporting}
                  className="hub-btn primary"
                >
                  {copiedConfig ? <Check size={14} /> : <Copy size={14} />}
                  {copiedConfig ? t('common.copied') : t('settings.copyToClipboard')}
                </button>
                <button
                  type="button"
                  onClick={handleDownloadConfig}
                  disabled={!mcpSettingsJson || exporting}
                  className="hub-btn"
                >
                  <Download size={14} />
                  {t('settings.downloadJson')}
                </button>
                <button
                  type="button"
                  onClick={() => void fetchMcpSettings()}
                  disabled={exporting}
                  className="hub-btn"
                >
                  <RefreshCw size={14} className={exporting ? 'animate-spin' : ''} />
                  {t('common.refresh')}
                </button>
              </div>
              {mcpSettingsJson ? (
                <pre className="hub-mono max-h-96 overflow-x-auto rounded-md border border-[var(--hub-line)] bg-[var(--hub-surface)] p-3.5 text-xs text-[var(--hub-ink)]">
                  {mcpSettingsJson}
                </pre>
              ) : (
                <p className="text-xs text-[var(--hub-ink-3)]">{t('app.loading')}</p>
              )}
            </div>
          </SettingsRow>
        </SettingsCard>
      </PermissionChecker>

      <ConfirmDialog
        isOpen={showClearCacheDialog}
        onClose={() => setShowClearCacheDialog(false)}
        onConfirm={() => {
          setShowClearCacheDialog(false);
          void handleClearCache();
        }}
        title={t('settings.clearCache')}
        message={
          t('settings.clearCacheConfirm') ||
          'This will clear the npm and uv package caches. Servers may need to re-download packages on next start.'
        }
        confirmText={t('settings.clearCache')}
        variant="warning"
      />
    </div>
  );
};

export default InstallMaintenanceSection;
