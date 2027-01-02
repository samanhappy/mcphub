import type { FrontendExtensionLocales } from '../../extensions/registry';

const enEeFederation = {
  navTitle: 'Identity Federation',
  title: 'Identity Federation',
  subtitle:
    'Manage outbound OAuth 2.0 Token Exchange (Keycloak & Casdoor RFC 8693) and Microsoft Entra ID On-Behalf-Of (OBO) policies.',
  refresh: 'Refresh',
  disabledTitle: 'Identity Federation is Disabled',
  disabledDescription:
    'Set MCPHUB_IDENTITY_FEDERATION_ENABLED=true in your deployment environment and restart MCPHub to enable outbound token exchange.',
  forbiddenTitle: 'Permission Required',
  forbiddenDescription: 'Managing Identity Federation requires settings administration permissions.',
  tabs: {
    providers: 'Identity Providers',
    targets: 'Enrolled Servers',
  },
  providers: {
    add: 'Add Provider',
    edit: 'Edit Provider',
    delete: 'Delete',
    diagnose: 'Diagnose',
    empty: 'No identity providers configured yet.',
    secretResolved: 'Secret resolved',
    secretMissing: 'Secret missing in env',
    keycloakLabel: 'Keycloak (RFC 8693)',
    casdoorLabel: 'Casdoor (RFC 8693)',
    entraLabel: 'Microsoft Entra ID (OBO · Beta)',
  },
  targets: {
    add: 'Enroll Server',
    edit: 'Edit',
    pause: 'Pause',
    resume: 'Resume',
    enabled: 'Enabled',
    paused: 'Paused (Fail-Closed)',
    delete: 'Remove',
    empty: 'No Streamable HTTP servers enrolled for federated token exchange.',
    urlDrift: 'URL Drift Detected',
  },
  actions: {
    save: 'Save',
    cancel: 'Cancel',
  },
};

const zhEeFederation = {
  navTitle: '身份联邦',
  title: '身份联邦 (Identity Federation)',
  subtitle:
    '管理出站 OAuth 2.0 Token Exchange（Keycloak / Casdoor RFC 8693）与 Microsoft Entra ID On-Behalf-Of（OBO）策略。',
  refresh: '刷新',
  disabledTitle: '身份联邦未启用',
  disabledDescription:
    '请在部署环境中设置 MCPHUB_IDENTITY_FEDERATION_ENABLED=true 并重启 MCPHub 以启用出站换票能力。',
  forbiddenTitle: '需要管理权限',
  forbiddenDescription: '管理身份联邦需要系统设置管理权限。',
  tabs: {
    providers: '身份提供商 (IdP)',
    targets: '已纳管 MCP Server',
  },
  providers: {
    add: '新增 IdP',
    edit: '编辑 IdP',
    delete: '删除',
    diagnose: '运行诊断',
    empty: '尚未配置任何身份提供商。',
    secretResolved: '密钥引用已解析',
    secretMissing: '环境变量缺失',
    keycloakLabel: 'Keycloak (RFC 8693)',
    casdoorLabel: 'Casdoor (RFC 8693)',
    entraLabel: 'Microsoft Entra ID (OBO · Beta)',
  },
  targets: {
    add: '纳管 Server',
    edit: '编辑',
    pause: '暂停',
    resume: '恢复',
    enabled: '已启用',
    paused: '已暂停 (Fail-Closed)',
    delete: '移除',
    empty: '尚未纳管任何 Streamable HTTP MCP Server。',
    urlDrift: '检测到 URL 漂移',
  },
  actions: {
    save: '保存',
    cancel: '取消',
  },
};

export const EE_FEDERATION_LOCALES: FrontendExtensionLocales = {
  en: { eeFederation: enEeFederation },
  zh: { eeFederation: zhEeFederation },
};
