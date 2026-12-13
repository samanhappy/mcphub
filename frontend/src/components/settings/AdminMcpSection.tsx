import React from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, ShieldCheck } from 'lucide-react';
import { useRuntimeSettings, useSettingsActions } from '@/hooks/useSettingsData';
import { PermissionChecker } from '@/components/PermissionChecker';
import { PERMISSIONS } from '@/constants/permissions';
import { useToast } from '@/contexts/ToastContext';
import { copyText } from '@/utils/clipboard';
import { getBasePath } from '@/utils/runtime';
import {
  SettingsAlert,
  SettingsCard,
  SettingsStatusBadge,
  SettingsToggleRow,
} from './SettingsPrimitives';

interface AdminMcpSectionProps {
  highlightedSection?: string | null;
}

/** Settings for the admin MCP endpoint (`/mcp-admin`, ADR 0007). */
export const AdminMcpSection: React.FC<AdminMcpSectionProps> = ({ highlightedSection }) => {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { adminMcpConfig, installConfig, routingConfig, initialLoading } = useRuntimeSettings();
  const { isSectionSaving, updateAdminMcpConfig } = useSettingsActions();
  const saving = isSectionSaving('adminMcp');
  const unavailable = adminMcpConfig.hosted;
  const baseUrl =
    installConfig?.baseUrl?.replace(/\/+$/, '') || `${window.location.origin}${getBasePath()}`;
  const endpoint = `${baseUrl}/mcp-admin`;

  const copyEndpoint = async () => {
    const ok = await copyText(endpoint);
    showToast(ok ? t('common.copySuccess') : t('common.copyFailed'), ok ? 'success' : 'error');
  };

  return (
    <PermissionChecker permissions={PERMISSIONS.SETTINGS_SYSTEM_CONFIG}>
      <SettingsCard
        id="admin-mcp"
        title={t('settings.adminMcp.title')}
        description={t('settings.adminMcp.description')}
        icon={<ShieldCheck size={15} />}
        badge={<SettingsStatusBadge active={adminMcpConfig.enabled} />}
        highlighted={highlightedSection === 'admin-mcp'}
      >
        <div className="space-y-3">
          {unavailable && (
            <SettingsAlert variant="info">{t('settings.adminMcp.hosted')}</SettingsAlert>
          )}
          {adminMcpConfig.envOverridden && !unavailable && (
            <SettingsAlert variant="info">{t('settings.adminMcp.envOverridden')}</SettingsAlert>
          )}
          {adminMcpConfig.enabled && routingConfig.skipAuth && (
            <SettingsAlert variant="warning">
              {t('settings.adminMcp.skipAuthWarning')}
            </SettingsAlert>
          )}

          <SettingsToggleRow
            id="admin-mcp-enabled-toggle"
            label={t('settings.adminMcp.enabled')}
            description={t('settings.adminMcp.enabledDescription')}
            checked={adminMcpConfig.enabled}
            disabled={initialLoading || saving || unavailable || adminMcpConfig.envOverridden}
            onCheckedChange={(checked) => void updateAdminMcpConfig({ enabled: checked })}
          />
          <SettingsToggleRow
            id="admin-mcp-readonly-toggle"
            label={t('settings.adminMcp.readOnly')}
            description={t('settings.adminMcp.readOnlyDescription')}
            checked={adminMcpConfig.readOnly}
            disabled={initialLoading || saving || unavailable}
            onCheckedChange={(checked) => void updateAdminMcpConfig({ readOnly: checked })}
          />

          {adminMcpConfig.enabled && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-[var(--hub-ink-2)]">
                {t('settings.adminMcp.endpoint')}
              </div>
              <div className="flex items-center gap-2">
                <code className="hub-mono min-w-0 flex-1 truncate rounded-md border border-[var(--hub-line)] px-2.5 py-1.5 text-xs">
                  {endpoint}
                </code>
                <button
                  type="button"
                  className="hub-btn ghost sm"
                  onClick={() => void copyEndpoint()}
                  aria-label={t('settings.adminMcp.copyEndpoint')}
                  title={t('settings.adminMcp.copyEndpoint')}
                >
                  <Copy size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          <SettingsAlert variant="info">{t('settings.adminMcp.credentials')}</SettingsAlert>
          <SettingsAlert variant="warning">{t('settings.adminMcp.isolation')}</SettingsAlert>
        </div>
      </SettingsCard>
    </PermissionChecker>
  );
};

export default AdminMcpSection;
