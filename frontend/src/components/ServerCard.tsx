import PersonalOAuthControls from './PersonalOAuthControls';
import CapabilityBadges from './CapabilityBadges';
import { Link } from 'react-router-dom';
import { useState, useRef, useEffect, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronRight,
  Code2,
  BookOpen,
  AlertCircle,
  Copy,
  CopyPlus,
  Check,
  RefreshCw,
  Wrench,
  MessageSquare,
  FileText,
  MoreHorizontal,
  X,
  Edit3,
  Trash2,
  DownloadCloud,
  LogIn,
  LogOut,
  ScrollText,
  Package,
  Radio,
  type LucideIcon,
} from 'lucide-react';
import { Server, ServerCost } from '@/types';
import { apiPost } from '../utils/fetchInterceptor';
import { formatTokens } from '@/utils/contextCost';
import { ServerStatusDot } from '@/components/ui/StatusDot';
import ToolCard from '@/components/ui/ToolCard';
import PromptCard from '@/components/ui/PromptCard';
import ResourceTemplates from './ResourceTemplates';
import { useCanPerform } from '@/hooks/useCapabilities';
import ResourceCard from '@/components/ui/ResourceCard';
import DeleteDialog from '@/components/ui/DeleteDialog';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import CopyClientConfigDialog from '@/components/ui/CopyClientConfigDialog';
import { Select } from '@/components/ui/Select';
import { toClientSnippetTarget, type ClientSnippetTarget } from '@/utils/mcpClientSnippets';
import { copyText } from '@/utils/clipboard';
import { Switch } from '@/components/ui/ToggleGroup';
import { useToast } from '@/contexts/ToastContext';
import { useRuntimeSettings, useSettingsActions } from '@/hooks/useSettingsData';
import { useNewTools } from '@/hooks/useNewTools';
import { upstreamToolName } from '@/utils/toolChanges';
import { useAuth } from '@/contexts/AuthContext';
import { authorizeServerOAuth } from '@/services/serverOAuthService';
import { canManageServer } from '@/utils/serverPermissions';
import { getServerTagList } from '@/utils/serverTags';
import { getToolSearchMatches, matchesVisibleServerFields } from '@/utils/serverFilters';
import type { ServerFormTab } from '@/utils/serverFormUi';
import {
  getServerVisibilityDisplay,
  getServerVisibilityOptions,
  normalizeServerVisibility,
} from '@/utils/serverVisibility';

interface ServerCardProps {
  server: Server;
  cost?: ServerCost;
  // Active Servers-page search term. Used to explain tool-name matches, which
  // are invisible on the collapsed card (#2123).
  searchQuery?: string;
  onRemove: (serverName: string) => void;
  onEdit: (server: Server, initialTab?: ServerFormTab) => void;
  onDuplicate?: (server: Server) => void;
  isDuplicating?: boolean;
  onToggle?: (server: Server, enabled: boolean) => Promise<boolean>;
  onVisibilityChange?: (server: Server, visibility: 'private' | 'group' | 'public') => Promise<boolean>;
  onRefresh?: () => void;
  onReload?: (server: Server) => Promise<boolean>;
  onReinstall?: (server: Server) => Promise<boolean>;
  onOAuthDisconnect?: (server: Server) => Promise<boolean>;
}

type CapabilityTabKey = 'tools' | 'prompts' | 'resources' | 'templates';

type CapabilitySummary = {
  key: CapabilityTabKey;
  icon: LucideIcon;
  label: string;
  total: number | undefined;
  enabled: number | undefined;
};

const capabilityCount = ({ total, enabled }: CapabilitySummary) =>
  total === undefined ? '—' : `${enabled}/${total}`;

interface LoadingControlProps {
  isLoading: boolean;
  children: ReactNode;
  className?: string;
  overlayStyle?: CSSProperties;
  spinnerSize?: number;
}

const LoadingControl = ({
  isLoading,
  children,
  className,
  overlayStyle,
  spinnerSize = 12,
}: LoadingControlProps) => (
  <div className={className ? `relative flex items-center ${className}` : 'relative flex items-center'} aria-busy={isLoading}>
    <div
      className="flex w-full items-center justify-center"
      style={{
        visibility: isLoading ? 'hidden' : 'visible',
        pointerEvents: isLoading ? 'none' : 'auto',
      }}
    >
      {children}
    </div>
    {isLoading && (
      <div
        className="pointer-events-none absolute inset-0 flex items-center justify-center"
        style={{
          background: 'var(--hub-surface)',
          border: '1px solid var(--hub-line-2)',
          borderRadius: 8,
          ...overlayStyle,
        }}
      >
        <RefreshCw size={spinnerSize} className="animate-spin" style={{ color: 'var(--hub-ink-3)' }} />
      </div>
    )}
  </div>
);

const CapabilityIcon = ({ icon: Icon }: { icon: LucideIcon }) => (
  <span className="hub-server-capability-icon" aria-hidden="true">
    <Icon size={11.5} strokeWidth={1.9} className="block" />
  </span>
);

const transportLabel = (t: any, type?: string) => {
  if (!type) return null;
  if (type === 'stdio') return t('server.typeStdio') || 'stdio';
  if (type === 'sse') return t('server.typeSse') || 'sse';
  if (type === 'streamable-http') return t('server.typeStreamableHttp') || 'http';
  if (type === 'openapi') return t('server.typeOpenapi') || 'openapi';
  if (type === 'graphql') return t('server.typeGraphql') || 'graphql';
  if (type === 'route') return t('server.typeRoute') || 'route';
  return type;
};

const MCP_APPS_MIME_TYPE = 'text/html;profile=mcp-app';

const hasMcpAppsMetadata = (metadata?: Record<string, unknown>) => {
  if (!metadata) return false;
  return Boolean(metadata.ui || metadata['ui/resourceUri']);
};

const serverExposesMcpApp = (server: Server) => {
  return Boolean(
    server.tools?.some((tool) => hasMcpAppsMetadata(tool._meta)) ||
      server.resources?.some(
        (resource) =>
          resource.uri?.startsWith('ui://') ||
          resource.mimeType === MCP_APPS_MIME_TYPE ||
          hasMcpAppsMetadata(resource._meta),
      ),
  );
};

const ServerCard = ({
  server,
  cost,
  searchQuery = '',
  onRemove,
  onEdit,
  onDuplicate,
  isDuplicating = false,
  onToggle,
  onVisibilityChange,
  onRefresh,
  onReload,
  onReinstall,
  onOAuthDisconnect,
}: ServerCardProps) => {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { installConfig, nameSeparator, initialLoading } = useRuntimeSettings();
  const { exportMCPSettings } = useSettingsActions();
  const { auth } = useAuth();
  const canBrowseTemplates = useCanPerform('resource.list');
  // The same check the sidebar and the logs API make.
  const canViewLogs = useCanPerform('diagnostics.read');
  const logsPath = `/logs?server=${encodeURIComponent(server.name)}`;
  // Wait for the real name separator and user, or the baseline can store wrong names.
  const { newTools, acknowledge: acknowledgeNewTools } = useNewTools(
    server,
    nameSeparator,
    auth.user?.username,
    !initialLoading && !auth.loading,
  );
  const newToolSet = new Set(newTools);
  const baseUrl = installConfig?.baseUrl?.replace(/\/+$/, '') || '';

  const [expanded, setExpanded] = useState(false);
  const [expandedTab, setExpandedTab] = useState<
    'route' | CapabilityTabKey | 'skills' | 'events' | 'cost' | null
  >(server.routeStatus ? 'route' : null);
  const browsingTemplates = expanded && expandedTab === 'templates' && canBrowseTemplates;
  // undefined uses the server snapshot. A failed or changing selection has no known count.
  const [listedCount, setListedCount] = useState<number | null>();
  const templateCount =
    !browsingTemplates || listedCount === undefined ? server.resourceTemplateCount : listedCount ?? undefined;
  useEffect(() => {
    if (!browsingTemplates) setListedCount(undefined);
  }, [browsingTemplates]);
  const [isRecheckingRoute, setIsRecheckingRoute] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [showReinstallDialog, setShowReinstallDialog] = useState(false);
  const [showOAuthDisconnectDialog, setShowOAuthDisconnectDialog] = useState(false);
  const [clientConfigTarget, setClientConfigTarget] = useState<ClientSnippetTarget | null>(null);
  const [isToggling, setIsToggling] = useState(false);
  const [isUpdatingVisibility, setIsUpdatingVisibility] = useState(false);
  const [isReloading, setIsReloading] = useState(false);
  const [isReinstalling, setIsReinstalling] = useState(false);
  const [isDisconnectingOAuth, setIsDisconnectingOAuth] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showErrorPopover, setShowErrorPopover] = useState(false);
  const [copiedError, setCopiedError] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const errorPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setShowMenu(false);
      if (errorPopoverRef.current && !errorPopoverRef.current.contains(event.target as Node))
        setShowErrorPopover(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const totalTools = server.tools?.length || 0;
  const enabledTools = server.tools?.filter((tool) => tool.enabled !== false).length || 0;
  // A server can reach the list through a tool name alone while its name, note
  // and tags show nothing about the query, which makes the result look wrong
  // (#2123). Name the matching tools so the hit is explainable without expanding.
  const matchedTools =
    searchQuery && !matchesVisibleServerFields(server, searchQuery)
      ? getToolSearchMatches(server, searchQuery)
      : [];
  const matchedToolsPreview = matchedTools.slice(0, 3).join(', ');
  const matchedToolsHint =
    matchedTools.length > 3 ? `${matchedToolsPreview} +${matchedTools.length - 3}` : matchedToolsPreview;
  const totalPrompts = server.prompts?.length || 0;
  const enabledPrompts = server.prompts?.filter((p) => p.enabled !== false).length || 0;
  const totalResources = server.resources?.length || 0;
  const enabledResources = server.resources?.filter((r) => r.enabled !== false).length || 0;
  const isMcpApp = serverExposesMcpApp(server) || server.capabilitySummary?.apps === true;
  const enabled = server.enabled !== false;
  const canManage = canManageServer(server, auth.user);
  const isStdioServer =
    server.config?.type === 'stdio' ||
    (!server.config?.type && Boolean(server.config?.command));
  const serverStagingAdapter = server.config?.staging?.adapter;
  const serverHasStagingAdapter = Boolean(serverStagingAdapter);
  // Reinstall is only available for stdio servers using npx or uvx
  const supportsReinstall =
    server.config?.command === 'npx' || server.config?.command === 'uvx';
  const packageVersion = supportsReinstall ? server.packageVersion : undefined;
  const displayedVersion = packageVersion || server.version;
  const showOptionalAuthorize =
    enabled &&
    server.status === 'connected' &&
    server.config?.oauth?.identityMode !== 'personal' &&
    server.config?.oauth?.enabled !== false &&
    server.oauth?.authorizationState === 'unknown' &&
    !server.oauth.connected;
  const supportsOAuthDisconnect = Boolean(server.config?.oauth?.identityMode !== 'personal' && server.oauth?.connected && onOAuthDisconnect);

  const handleToggle = async (nextEnabled: boolean) => {
    if (!canManage || isToggling || !onToggle) return;
    setIsToggling(true);
    try {
      await onToggle(server, nextEnabled);
    } finally {
      setIsToggling(false);
    }
  };

  const handleReload = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setShowMenu(false);
    if (!canManage || isReloading || !onReload) return;
    setIsReloading(true);
    try {
      const success = await onReload(server);
      if (success) {
        showToast(t('server.reloadSuccess') || 'Server reloaded successfully', 'success');
      } else {
        showToast(t('server.reloadError', { serverName: server.name }) || 'Failed to reload', 'error');
      }
    } finally {
      setIsReloading(false);
    }
  };

  const handleReinstall = async () => {
    setShowMenu(false);
    if (!canManage || isReinstalling || !onReinstall) return;
    setIsReinstalling(true);
    try {
      const success = await onReinstall(server);
      if (success) {
        showToast(t('server.reinstallSuccess') || 'Server reinstall initiated', 'success');
      } else {
        showToast(
          t('server.reinstallError', { serverName: server.name }) || 'Failed to reinstall',
          'error',
        );
      }
    } finally {
      setIsReinstalling(false);
    }
  };

  const handleOAuthDisconnect = async () => {
    setShowMenu(false);
    if (!canManage || isDisconnectingOAuth || !onOAuthDisconnect) return;
    setIsDisconnectingOAuth(true);
    try {
      const success = await onOAuthDisconnect(server);
      if (success) {
        showToast(t('server.disconnectOAuthSuccess') || 'Server OAuth disconnected', 'success');
      } else {
        showToast(
          t('server.disconnectOAuthError', { serverName: server.name }) || 'Failed to disconnect OAuth',
          'error',
        );
      }
    } finally {
      setIsDisconnectingOAuth(false);
    }
  };

  const handleVisibilityChange = async (nextValue: string) => {
    if (!canManage || isUpdatingVisibility || !onVisibilityChange) return;

    const nextVisibility = nextValue as 'private' | 'group' | 'public';
    if (nextVisibility === normalizeServerVisibility(server.visibility ?? server.config?.visibility)) {
      return;
    }

    setIsUpdatingVisibility(true);
    try {
      await onVisibilityChange(server, nextVisibility);
    } finally {
      setIsUpdatingVisibility(false);
    }
  };

  const handleCopyError = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!server.error) return;
    const ok = await copyText(server.error);
    if (ok) {
      setCopiedError(true);
      showToast(t('common.copySuccess') || 'Copied', 'success');
      setTimeout(() => setCopiedError(false), 1500);
    } else {
      showToast(t('common.copyFailed') || 'Copy failed', 'error');
    }
  };

  const handleCopyConfig = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setShowMenu(false);
    if (!canManage) return;
    try {
      const result = await exportMCPSettings(server.name);
      const exported = result?.data?.mcpServers?.[server.name];
      if (!result || !result.success || !exported) {
        showToast(result?.message || t('common.copyFailed') || 'Copy failed', 'error');
        return;
      }
      setClientConfigTarget(toClientSnippetTarget(server.name, exported));
    } catch (error) {
      console.error('Error copying server configuration:', error);
      showToast(t('common.copyFailed') || 'Copy failed', 'error');
    }
  };

  const [isAuthorizingOAuth, setIsAuthorizingOAuth] = useState(false);

  const handleOAuth = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isAuthorizingOAuth) return;

    // Open during the click gesture; browsers may block popups opened after an await.
    const w = 600;
    const h = 700;
    const left = window.screen.width / 2 - w / 2;
    const top = window.screen.height / 2 - h / 2;
    // A new window per attempt: a shared window name would hand two cards'
    // pending authorizations the same window, so one card's cleanup (close on
    // failure or "connected") would close the other card's sign-in.
    const openPopup = (url: string) =>
      window.open(url, '_blank', `popup,width=${w},height=${h},left=${left},top=${top}`);

    // The stored URL expires 10 minutes after it was generated (#1682). Managers ask the
    // hub for one the callback will still accept; others can only use the stored link.
    let authorizationUrl = server.oauth?.authorizationUrl;
    let clientIdConfigured = server.oauth?.clientIdConfigured;
    if (canManage) {
      const popup = openPopup('about:blank');
      if (popup) popup.opener = null;
      setIsAuthorizingOAuth(true);
      try {
        const result = await authorizeServerOAuth(server.name);
        if (!result.success || !result.data) {
          throw new Error(result.message || t('status.oauthAuthorizeError'));
        }
        if (result.data.status === 'connected') {
          popup?.close();
          showToast(t('status.oauthAlreadyConnected'), 'success');
          onRefresh?.();
          return;
        }
        authorizationUrl = result.data.authorizationUrl;
        clientIdConfigured = result.data.clientIdConfigured;
        if (!authorizationUrl) {
          throw new Error(t('status.oauthAuthorizeError'));
        }
        // The user may have closed the blank window while the hub prepared the link.
        if (popup && !popup.closed) {
          popup.location.replace(authorizationUrl);
        } else if (!openPopup(authorizationUrl)) {
          // Outside the click gesture the browser usually blocks this second attempt.
          showToast(t('status.oauthPopupBlocked'), 'warning');
          onRefresh?.();
          return;
        }
        onRefresh?.();
      } catch (error) {
        popup?.close();
        showToast(error instanceof Error ? error.message : t('status.oauthAuthorizeError'), 'error');
        return;
      } finally {
        setIsAuthorizingOAuth(false);
      }
    } else if (authorizationUrl) {
      if (!openPopup(authorizationUrl)) {
        showToast(t('status.oauthPopupBlocked'), 'warning');
        return;
      }
    } else {
      // The stored link expired (it is dropped at startup) and only someone who
      // manages the server can start a new authorization.
      showToast(t('status.oauthAskManager'), 'info');
      return;
    }

    showToast(t('status.oauthWindowOpened'), 'info');
    // When a static clientId is configured, the provider's OAuth client is registered
    // with its own redirect-URI allow-list, which often excludes this hub's callback and
    // makes the provider reject the authorize request with "invalid redirect_uri". Warn the
    // user and point them to removing clientId so MCPHub can dynamically register its own.
    if (clientIdConfigured) {
      showToast(t('status.oauthClientIdHint'), 'warning');
    }
  };

  const handleToolToggle = async (toolName: string, enabled: boolean) => {
    try {
      const { toggleTool } = await import('@/services/toolService');
      const result = await toggleTool(server.name, toolName, enabled);
      if (result.success) {
        showToast(t(enabled ? 'tool.enableSuccess' : 'tool.disableSuccess', { name: toolName }), 'success');
        onRefresh?.();
      } else {
        showToast(result.error || t('tool.toggleFailed'), 'error');
      }
    } catch (err) {
      console.error(err);
      showToast(t('tool.toggleFailed'), 'error');
    }
  };

  const handlePromptToggle = async (promptName: string, enabled: boolean) => {
    try {
      const { togglePrompt } = await import('@/services/promptService');
      const result = await togglePrompt(server.name, promptName, enabled);
      if (result.success) {
        showToast(t(enabled ? 'tool.enableSuccess' : 'tool.disableSuccess', { name: promptName }), 'success');
        onRefresh?.();
      } else {
        showToast(result.error || t('tool.toggleFailed'), 'error');
      }
    } catch (err) {
      console.error(err);
      showToast(t('tool.toggleFailed'), 'error');
    }
  };

  const handleResourceToggle = async (resourceUri: string, enabled: boolean) => {
    try {
      const { toggleResource } = await import('@/services/resourceService');
      const result = await toggleResource(server.name, resourceUri, enabled);
      if (result.success) {
        showToast(t(enabled ? 'tool.enableSuccess' : 'tool.disableSuccess', { name: resourceUri }), 'success');
        onRefresh?.();
      } else {
        showToast(result.error || t('tool.toggleFailed'), 'error');
      }
    } catch (err) {
      console.error(err);
      showToast(t('tool.toggleFailed'), 'error');
    }
  };

  const handleToolDescriptionUpdate = (_name: string, _desc: string, options?: { restored?: boolean }) => {
    showToast(
      options?.restored ? t('tool.restoreDefaultSuccess') : t('tool.descriptionUpdateSuccess'),
      'success',
    );
    onRefresh?.();
  };

  const handleToolTagsUpdate = () => {
    showToast(t('tool.tagsUpdateSuccess'), 'success');
    onRefresh?.();
  };

  const handlePromptDescriptionUpdate = (_name: string, _desc: string, options?: { restored?: boolean }) => {
    showToast(
      options?.restored ? t('prompt.restoreDefaultSuccess') : t('prompt.descriptionUpdateSuccess'),
      'success',
    );
    onRefresh?.();
  };

  const handleResourceDescriptionUpdate = async (
    resourceUri: string,
    description: string,
    options?: { restored?: boolean },
  ) => {
    try {
      const { updateResourceDescription, resetResourceDescription } = await import(
        '@/services/resourceService'
      );
      const result = options?.restored
        ? await resetResourceDescription(server.name, resourceUri)
        : await updateResourceDescription(server.name, resourceUri, description);
      if (result.success) {
        showToast(
          options?.restored
            ? t('builtinResources.restoreDefaultSuccess')
            : t('builtinResources.descriptionUpdateSuccess'),
          'success',
        );
        onRefresh?.();
      } else {
        showToast(
          result.error ||
            (options?.restored
              ? t('builtinResources.restoreDefaultFailed')
              : t('builtinResources.descriptionUpdateFailed')),
          'error',
        );
      }
    } catch (err) {
      console.error(err);
      showToast(
        options?.restored
          ? t('builtinResources.restoreDefaultFailed')
          : t('builtinResources.descriptionUpdateFailed'),
        'error',
      );
    }
  };

  // Derive the launch command/URL for the technical display.
  const launchCmd = (() => {
    const c = server.config;
    if (!c) return '';
    if (c.url) return c.url;
    const parts: string[] = [];
    if (c.command) parts.push(c.command);
    if (c.args?.length) parts.push(...c.args);
    return parts.join(' ');
  })();

  const serverEndpoint = `${baseUrl}/mcp/${server.name}`;
  const serverOpenApiEndpoint = `${baseUrl}/openapi/${encodeURIComponent(server.name)}`;

  const copyEndpoint = async (value: string) => {
    const ok = await copyText(value);
    showToast(
      ok ? t('common.copySuccess') || 'Copied' : t('common.copyFailed') || 'Failed',
      ok ? 'success' : 'error',
    );
  };
  const translateVisibility = (key: string, options?: { defaultValue?: string }) => t(key, options);
  const visibility = getServerVisibilityDisplay(
    translateVisibility,
    server.visibility ?? server.config?.visibility,
  );
  const visibilityOptions = getServerVisibilityOptions(translateVisibility, visibility.value);
  // Optional repository/documentation links (#1495). Missing links render
  // nothing at all, so a server without metadata keeps the compact row height.
  const serverLinks: Array<{
    key: string;
    href: string;
    label: string;
    Icon: LucideIcon;
  }> = [];
  if (server.config?.repositoryUrl) {
    serverLinks.push({
      key: 'repository',
      href: server.config.repositoryUrl,
      label: t('server.repositoryLink'),
      Icon: Code2,
    });
  }
  if (server.config?.documentationUrl) {
    serverLinks.push({
      key: 'documentation',
      href: server.config.documentationUrl,
      label: t('server.documentationLink'),
      Icon: BookOpen,
    });
  }

  const capabilitySummaries: CapabilitySummary[] = [
    {
      key: 'tools',
      icon: Wrench,
      total: totalTools,
      enabled: enabledTools,
      label: t('server.tools'),
    },
    {
      key: 'prompts',
      icon: MessageSquare,
      total: totalPrompts,
      enabled: enabledPrompts,
      label: t('server.prompts'),
    },
    {
      key: 'resources',
      icon: FileText,
      total: totalResources,
      enabled: enabledResources,
      label: t('nav.resources'),
    },
  ];
  if (canBrowseTemplates) {
    capabilitySummaries.push({
      key: 'templates',
      icon: Code2,
      total: templateCount,
      enabled: templateCount,
      label: t('resourceTemplates.title'),
    });
  }

  return (
    <>
      <div
        className="hub-card overflow-visible"
        style={{ marginBottom: 10 }}
      >
        {/* Main row */}
        <div
          className="hub-server-card-row cursor-pointer px-4 py-3 transition-colors hover:bg-[var(--hub-surface-hover)]"
          style={{ '--capability-count': capabilitySummaries.length } as CSSProperties}
          onClick={() => setExpanded(!expanded)}
        >
          {/* Name + description */}
          <div className="flex items-center gap-2.5 min-w-0">
            <ChevronRight
              size={12}
              style={{
                color: 'var(--hub-ink-3)',
                transform: expanded ? 'rotate(90deg)' : 'none',
                transition: 'transform 0.15s',
                flexShrink: 0,
              }}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span
                  className="hub-mono min-w-0 max-w-full truncate"
                  title={server.name}
                  style={{
                    fontSize: 13.5,
                    color: enabled ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
                  }}
                >
                  {server.name}
                </span>
                {displayedVersion && (
                  <span
                    className="hub-tag min-w-0"
                    title={`${t(packageVersion ? 'server.packageVersion' : 'server.reportedVersion')}: ${displayedVersion}`}
                    style={{ fontSize: 11 }}
                  >
                    <span className="truncate">v{displayedVersion}</span>
                  </span>
                )}
                {supportsReinstall && server.updateAvailable && server.latestVersion && (
                  <span
                    className="hub-tag min-w-0"
                    title={`${t('server.updateAvailable')}: ${server.latestVersion}`}
                    style={{ fontSize: 11, color: 'var(--hub-warn)' }}
                  >
                    <span className="truncate">↑ {server.latestVersion}</span>
                  </span>
                )}
                <CapabilityBadges
                  apps={isMcpApp}
                  skills={server.capabilitySummary?.skills}
                  events={server.capabilitySummary?.events}
                  tasks={server.capabilitySummary?.tasks}
                />
                {server.error && (
                  <div className="relative" ref={errorPopoverRef}>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowErrorPopover((v) => !v);
                      }}
                      className="text-[var(--hub-err)] hover:opacity-80"
                      aria-label={t('server.viewErrorDetails')}
                    >
                      <AlertCircle size={14} />
                    </button>
                    {showErrorPopover && (
                      <div
                        className="absolute z-20 mt-1.5 hub-card"
                        style={{
                          left: 0,
                          top: '100%',
                          width: 460,
                          maxHeight: 320,
                          overflow: 'hidden',
                          boxShadow: '0 8px 24px rgba(0,0,0,0.08)',
                        }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div
                          className="flex items-center justify-between px-3 py-2"
                          style={{ borderBottom: '1px solid var(--hub-line-2)' }}
                        >
                          <div className="flex items-center gap-2">
                            <span
                              className="text-[12px] font-medium"
                              style={{ color: 'var(--hub-err)' }}
                            >
                              {t('server.errorDetails')}
                            </span>
                            <button
                              onClick={handleCopyError}
                              className="hub-icon-btn sm"
                              title={t('common.copy')}
                            >
                              {copiedError ? (
                                <Check size={12} className="text-[var(--hub-ok)]" />
                              ) : (
                                <Copy size={12} />
                              )}
                            </button>
                            {canViewLogs && (
                              <Link
                                to={logsPath}
                                className="inline-flex items-center gap-1 text-[12px] hover:underline"
                                style={{ color: 'var(--hub-ink-2)' }}
                              >
                                <ScrollText size={12} aria-hidden="true" /> {t('server.viewLogs')}
                              </Link>
                            )}
                          </div>
                          <button
                            onClick={() => setShowErrorPopover(false)}
                            className="hub-icon-btn sm"
                            aria-label={t('app.closeButton')}
                          >
                            <X size={12} />
                          </button>
                        </div>
                        <div
                          className="p-3 overflow-auto hub-mono"
                          style={{ maxHeight: 260, fontSize: 12 }}
                        >
                          <pre className="whitespace-pre-wrap break-words m-0" style={{ color: 'var(--hub-ink-2)' }}>
                            {server.error}
                          </pre>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
              {(!!server.config?.credentialTemplate?.length || (isStdioServer && serverHasStagingAdapter)) && (
                <div className="flex flex-wrap items-center gap-1" style={{ marginTop: 2 }}>
                  {!!server.config?.credentialTemplate?.length && (
                    <Link
                      className="hub-tag text-xs"
                      to={`/credentials?server=${encodeURIComponent(server.name)}`}
                      onClick={(event) => event.stopPropagation()}
                    >
                      {t('credentials.personalBadge')} · {t('credentials.manage')}
                    </Link>
                  )}
                  {isStdioServer && serverHasStagingAdapter && (
                    canManage ? (
                      <button
                        type="button"
                        className="hub-tag accent inline-flex items-center gap-1 text-xs cursor-pointer"
                        onClick={(event) => {
                          event.stopPropagation();
                          onEdit(server, 'runtime');
                        }}
                        title={t('server.stagingTitle')}
                      >
                        <Package size={11} aria-hidden="true" />
                        {t('server.stagingTitle')}: {serverStagingAdapter}
                      </button>
                    ) : (
                      <span className="hub-tag accent inline-flex items-center gap-1 text-xs">
                        <Package size={11} aria-hidden="true" />
                        {t('server.stagingTitle')}: {serverStagingAdapter}
                      </span>
                    )
                  )}
                </div>
              )}
              {server.config?.description && (
                <div
                  className="text-[11.5px] truncate"
                  style={{ color: 'var(--hub-ink-3)', marginTop: 1 }}
                  title={server.config.description}
                >
                  {server.config.description}
                </div>
              )}
              {getServerTagList(server).length > 0 && (
                <div className="flex flex-wrap gap-1" style={{ marginTop: 3 }}>
                  {getServerTagList(server).map((tag) => (
                    <span key={tag} className="hub-tag text-[11px]">
                      {tag}
                    </span>
                  ))}
                </div>
              )}
              {matchedTools.length > 0 && (
                <div
                  className="flex items-center gap-1 min-w-0 text-[11px]"
                  style={{ color: 'var(--hub-ink-3)', marginTop: 3 }}
                  title={matchedTools.join(', ')}
                >
                  <Wrench size={11} aria-hidden="true" className="flex-shrink-0" />
                  <span className="truncate">
                    {t('server.matchedTools', { tools: matchedToolsHint })}
                  </span>
                </div>
              )}
              {serverLinks.length > 0 && (
                <div className="flex flex-wrap items-center gap-2" style={{ marginTop: 3 }}>
                  {serverLinks.map(({ key, href, label, Icon }) => (
                    <a
                      key={key}
                      className="inline-flex items-center gap-1 text-[11.5px] hover:underline"
                      style={{ color: 'var(--hub-ink-2)' }}
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={href}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <Icon size={11} aria-hidden="true" />
                      {label}
                    </a>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Status */}
          <div className={`hub-server-card-status-cell min-w-0${enabled && server.recovery && server.status !== 'connected' ? ' hub-server-card-recovering' : ''}`}>
            {!server.requestScoped &&
            server.config?.oauth?.enabled !== false &&
            server.config?.oauth?.identityMode === 'personal' ? (
              <PersonalOAuthControls serverName={server.name} enabled={enabled} />
            ) : (
              <ServerStatusDot
                status={server.status}
                enabled={server.enabled}
                startOnDemand={server.config?.startOnDemand === true}
                requestScoped={server.requestScoped}
                onAuthClick={handleOAuth}
                authorizationState={server.oauth?.authorizationState}
                className="hub-server-card-status"
              />
            )}
            {enabled && server.recovery && server.status !== 'connected' && (
              <div className="text-xs mt-1" style={{ color: 'var(--hub-ink-3)', maxWidth: 160 }}>
                <div>
                  {server.recovery.nextAttemptAt
                    ? t('server.retryScheduled', {
                        time: new Date(server.recovery.nextAttemptAt).toLocaleTimeString(undefined, { hour12: false }),
                      })
                    : t('server.reconnecting')}
                </div>
                {server.recovery.lastAttemptAt && (
                  <div>
                    {t('server.lastRetry', {
                      count: server.recovery.attempts,
                      time: new Date(server.recovery.lastAttemptAt).toLocaleTimeString(undefined, { hour12: false }),
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Transport */}
          <div className="hub-server-card-transport-cell min-w-0">
            {server.config?.type ? (
              <span
                className="hub-tag hub-server-card-transport-tag"
                title={transportLabel(t, server.config.type) ?? undefined}
              >
                {transportLabel(t, server.config.type)}
              </span>
            ) : (
              <span style={{ color: 'var(--hub-ink-3)', fontSize: 12 }}>—</span>
            )}
            {!server.requestScoped &&
              server.config?.type !== 'openapi' &&
              server.config?.type !== 'graphql' &&
              server.config?.type !== 'route' && (
              <span className="hub-server-card-protocol" title={t('server.protocolVersion')}>
                MCP{' '}
                {enabled && server.status === 'connected' && server.protocolVersion ? (
                  <span className="whitespace-nowrap">{server.protocolVersion}</span>
                ) : (
                  t('server.protocolVersionUnknown')
                )}
              </span>
            )}
          </div>

          <div className="hub-server-card-visibility min-w-0" onClick={(e) => e.stopPropagation()}>
            {canManage && onVisibilityChange ? (
              <LoadingControl
                isLoading={isUpdatingVisibility}
                className="w-full"
                overlayStyle={{ borderRadius: 6 }}
              >
                <Select
                  value={visibility.value}
                  onChange={handleVisibilityChange}
                  disabled={isUpdatingVisibility}
                  size="sm"
                  className="w-full"
                  aria-label={t('server.visibility', 'Visibility')}
                  title={visibility.longLabel}
                  options={visibilityOptions}
                />
              </LoadingControl>
            ) : (
              <span
                className={`hub-server-card-visibility-badge inline-flex items-center rounded-md border px-2 py-0.5 text-[11.5px] ${visibility.className}`}
                title={visibility.longLabel}
              >
                {visibility.shortLabel}
              </span>
            )}
          </div>

          {/* Capability counts */}
          {capabilitySummaries.map((tab) => {
            const { key, icon: Icon, total, label } = tab;
            const isEmpty = total === 0;
            const hasNew = key === 'tools' && newTools.length > 0;
            return (
              <span
                key={key}
                className={`hub-server-capability-stat hub-mono hub-num ${isEmpty ? 'is-empty' : ''} ${hasNew ? 'has-new' : ''}`}
                title={
                  hasNew
                    ? `${label}: ${capabilityCount(tab)} · ${t('server.newToolsCount', { count: newTools.length })}`
                    : `${label}: ${capabilityCount(tab)}`
                }
              >
                <span className="text-[var(--hub-ink-3)]">
                  <CapabilityIcon icon={Icon} />
                </span>
                <span className="hub-server-capability-value">
                  {isEmpty ? '0' : capabilityCount(tab)}
                </span>
              </span>
            );
          })}

          {/* Context Footprint stat */}
          {cost && cost.connected ? (
            <span
              className="hub-server-capability-stat hub-mono hub-num"
              title={`${t('cost.exposed')} ${cost.exposed} / ${t('cost.gross')} ${cost.gross} · ${t('cost.estimate')}`}
            >
              <span className="text-[var(--hub-ink-3)]">Σ</span>
              <span className="hub-server-capability-value">
                {formatTokens(cost.exposed)}/{formatTokens(cost.gross)}
              </span>
            </span>
          ) : cost ? (
            <span className="hub-server-capability-stat hub-mono is-empty" title={t('cost.notConnected')}>
              <span className="hub-server-capability-value">—</span>
            </span>
          ) : null}

          {/* Toggle switch */}
          <div className="flex items-center justify-center" onClick={(e) => e.stopPropagation()}>
            <LoadingControl
              isLoading={isToggling}
              className="h-[18px] w-[30px]"
              overlayStyle={{
                borderRadius: 999,
                background: 'var(--hub-bg-2)',
              }}
              spinnerSize={10}
            >
              <Switch
                checked={enabled}
                onCheckedChange={handleToggle}
                disabled={isToggling || !canManage}
                size="compact"
                aria-label={`${t(enabled ? 'server.disable' : 'server.enable')} ${server.name}`}
              />
            </LoadingControl>
          </div>

          {/* Menu */}
          <div className="relative" ref={menuRef}>
            {(canManage || canViewLogs) && (
              <button
                className="hub-icon-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowMenu((v) => !v);
                }}
                aria-label={t('common.moreActions')}
                aria-busy={isDuplicating}
              >
                {isDuplicating ? (
                  <RefreshCw size={14} className="animate-spin" />
                ) : (
                  <MoreHorizontal size={14} />
                )}
              </button>
            )}
            {(canManage || canViewLogs) && showMenu && (
              <div
                className="absolute right-0 top-full mt-1 z-20 hub-card"
                style={{ minWidth: 160, padding: 4 }}
                onClick={(e) => e.stopPropagation()}
              >
                {canViewLogs && (
                  <Link
                    to={logsPath}
                    className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                    style={{ color: 'var(--hub-ink)' }}
                  >
                    <ScrollText size={13} /> {t('server.viewLogs')}
                  </Link>
                )}
                {canManage && (
                  <>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowMenu(false);
                        onEdit(server);
                      }}
                      className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                      style={{ color: 'var(--hub-ink)' }}
                    >
                      <Edit3 size={13} /> {t('server.edit')}
                    </button>
                    {onDuplicate && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowMenu(false);
                          if (isDuplicating) return;
                          onDuplicate(server);
                        }}
                        disabled={isDuplicating}
                        aria-busy={isDuplicating}
                        className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left disabled:opacity-50 disabled:cursor-not-allowed"
                        style={{ color: 'var(--hub-ink)' }}
                      >
                        {isDuplicating ? (
                          <RefreshCw size={13} className="animate-spin" />
                        ) : (
                          <CopyPlus size={13} />
                        )}{' '}
                        {t('server.duplicate')}
                      </button>
                    )}
                    <button
                      onClick={handleCopyConfig}
                      className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                      style={{ color: 'var(--hub-ink)' }}
                    >
                      <Copy size={13} /> {t('server.copy')}
                    </button>
                    {onReload && (
                      <button
                        onClick={handleReload}
                        disabled={isReloading || isToggling || !enabled}
                        className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left disabled:opacity-50 disabled:cursor-not-allowed"
                        style={{ color: 'var(--hub-ink)' }}
                      >
                        <RefreshCw size={13} /> {t('server.reload')}
                      </button>
                    )}
                    {onReinstall && supportsReinstall && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowMenu(false);
                          if (!canManage || isReinstalling || !enabled) return;
                          setShowReinstallDialog(true);
                        }}
                        disabled={isReinstalling || isToggling || !enabled}
                        className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left disabled:opacity-50 disabled:cursor-not-allowed"
                        style={{ color: 'var(--hub-ink)' }}
                      >
                        <DownloadCloud size={13} /> {t('server.reinstall')}
                      </button>
                    )}
                    {showOptionalAuthorize && (
                      <button
                        type="button"
                        onClick={(e) => {
                          setShowMenu(false);
                          void handleOAuth(e);
                        }}
                        disabled={isAuthorizingOAuth}
                        className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left disabled:opacity-50 disabled:cursor-not-allowed"
                        style={{ color: 'var(--hub-ink)' }}
                      >
                        <LogIn size={13} /> {t('status.authorize')}
                      </button>
                    )}
                    {supportsOAuthDisconnect && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowMenu(false);
                          if (!canManage || isDisconnectingOAuth) return;
                          setShowOAuthDisconnectDialog(true);
                        }}
                        disabled={isDisconnectingOAuth}
                        className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left disabled:opacity-50 disabled:cursor-not-allowed"
                        style={{ color: 'var(--hub-ink)' }}
                      >
                        <LogOut size={13} /> {t('server.disconnectOAuth')}
                      </button>
                    )}
                    <div style={{ height: 1, background: 'var(--hub-line-2)', margin: '4px 0' }} />
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowMenu(false);
                        setShowDeleteDialog(true);
                      }}
                      className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                      style={{ color: 'var(--hub-err)' }}
                    >
                      <Trash2 size={13} /> {t('server.delete')}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Expanded detail */}
        {expanded && (
          <div
            style={{
              borderTop: '1px solid var(--hub-line-2)',
              background: 'var(--hub-bg-2)',
              padding: '14px 16px 16px 38px',
            }}
          >
            {server.config?.description && (
              <section
                className="mb-3"
                aria-labelledby={`server-about-${server.name}`}
              >
                <h3
                  id={`server-about-${server.name}`}
                  className="text-[11px] font-medium tracking-wide uppercase"
                  style={{ color: 'var(--hub-ink-3)', marginBottom: 6 }}
                >
                  {t('server.description')}
                </h3>
                <p
                  className="text-[13px] leading-5 whitespace-pre-wrap break-words m-0"
                  style={{ color: 'var(--hub-ink-2)' }}
                >
                  {server.config.description}
                </p>
              </section>
            )}
            {/* Capability tabs + endpoint on same row */}
            <div className="flex items-center gap-1 mb-2 flex-wrap">
              {server.routeStatus && (
                <button
                  onClick={() => setExpandedTab(expandedTab === 'route' ? null : 'route')}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] transition-colors hover:bg-[var(--hub-surface-hover)]"
                  style={{
                    background: expandedTab === 'route' ? 'var(--hub-surface)' : 'transparent',
                    border: '1px solid ' + (expandedTab === 'route' ? 'var(--hub-line)' : 'transparent'),
                    color: expandedTab === 'route' ? 'var(--hub-ink)' : 'var(--hub-ink-2)',
                  }}
                >
                  <span>{t('server.route.membersTab', 'Route Members')}</span>
                  <span
                    className="hub-mono hub-num"
                    style={{
                      color:
                        server.routeStatus.status === 'error'
                          ? 'var(--hub-danger)'
                          : 'var(--hub-ink-3)',
                      fontSize: 11,
                    }}
                  >
                    {server.routeStatus.members.filter((m) => m.status === 'ok').length}/
                    {server.routeStatus.members.length}
                  </span>
                </button>
              )}
              {capabilitySummaries.map((tab) => {
                const active = expandedTab === tab.key;
                const Icon = tab.icon;
                return (
                  <button
                    key={tab.key}
                    aria-pressed={active}
                    onClick={() => setExpandedTab(active ? null : tab.key)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] transition-colors hover:bg-[var(--hub-surface-hover)]"
                    style={{
                      background: active ? 'var(--hub-surface)' : 'transparent',
                      border: '1px solid ' + (active ? 'var(--hub-line)' : 'transparent'),
                      color: active ? 'var(--hub-ink)' : 'var(--hub-ink-2)',
                    }}
                  >
                    <CapabilityIcon icon={Icon} />
                    <span>{tab.label}</span>
                    <span className="hub-mono hub-num" style={{ color: 'var(--hub-ink-3)', fontSize: 11 }}>
                      {tab.total === 0 ? '0' : capabilityCount(tab)}
                    </span>
                    {tab.key === 'tools' && newTools.length > 0 && (
                      <span className="hub-tag accent" title={t('server.newToolsCount', { count: newTools.length })}>
                        +{newTools.length}
                      </span>
                    )}
                  </button>
                );
              })}

              {/* Upstream skills / events tabs (read-only previews) */}
              {server.upstreamSkills?.length ? (
                <button
                  onClick={() => setExpandedTab(expandedTab === 'skills' ? null : 'skills')}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] transition-colors hover:bg-[var(--hub-surface-hover)]"
                  style={{
                    background: expandedTab === 'skills' ? 'var(--hub-surface)' : 'transparent',
                    border: '1px solid ' + (expandedTab === 'skills' ? 'var(--hub-line)' : 'transparent'),
                    color: expandedTab === 'skills' ? 'var(--hub-ink)' : 'var(--hub-ink-2)',
                  }}
                  title={t('server.skillsCapabilityHint')}
                >
                  <CapabilityIcon icon={BookOpen} />
                  <span>{t('server.skillsCapability')}</span>
                  <span className="hub-mono hub-num" style={{ color: 'var(--hub-ink-3)', fontSize: 11 }}>
                    {server.upstreamSkills.length}
                  </span>
                </button>
              ) : null}
              {server.upstreamEvents?.length ? (
                <button
                  onClick={() => setExpandedTab(expandedTab === 'events' ? null : 'events')}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] transition-colors hover:bg-[var(--hub-surface-hover)]"
                  style={{
                    background: expandedTab === 'events' ? 'var(--hub-surface)' : 'transparent',
                    border: '1px solid ' + (expandedTab === 'events' ? 'var(--hub-line)' : 'transparent'),
                    color: expandedTab === 'events' ? 'var(--hub-ink)' : 'var(--hub-ink-2)',
                  }}
                  title={t('server.eventsCapabilityHint')}
                >
                  <CapabilityIcon icon={Radio} />
                  <span>{t('server.eventsCapability')}</span>
                  <span className="hub-mono hub-num" style={{ color: 'var(--hub-ink-3)', fontSize: 11 }}>
                    {server.upstreamEvents.length}
                  </span>
                </button>
              ) : null}

              {/* Context cost tab */}
              {cost && cost.connected && (
                <button
                  onClick={() => setExpandedTab(expandedTab === 'cost' ? null : 'cost')}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] transition-colors hover:bg-[var(--hub-surface-hover)]"
                  style={{
                    background: expandedTab === 'cost' ? 'var(--hub-surface)' : 'transparent',
                    border: '1px solid ' + (expandedTab === 'cost' ? 'var(--hub-line)' : 'transparent'),
                    color: expandedTab === 'cost' ? 'var(--hub-ink)' : 'var(--hub-ink-2)',
                  }}
                  title={t('cost.estimate')}
                >
                  <span style={{ color: 'var(--hub-ink-3)' }}>Σ</span>
                  <span>{t('cost.totalFootprint')}</span>
                  <span
                    className="hub-mono hub-num"
                    style={{ color: 'var(--hub-ink-3)', fontSize: 11 }}
                  >
                    {formatTokens(cost.exposed)}/{formatTokens(cost.gross)}
                  </span>
                </button>
              )}

              {/* Endpoint inline, pushed to the right */}
              <div className="ml-auto max-w-full flex-shrink-0 flex items-center justify-end gap-1.5 flex-wrap">
                <div className="hub-endpoint" style={{ height: 26 }}>
                  <div className="hub-endpoint-label">/mcp/</div>
                  <div className="hub-endpoint-url" title={serverEndpoint} style={{ maxWidth: 200 }}>
                    {server.name}
                  </div>
                  <button
                    type="button"
                    className="hub-endpoint-copy"
                    onClick={(e) => {
                      e.stopPropagation();
                      void copyEndpoint(serverEndpoint);
                    }}
                    title={t('common.copyUrl')}
                  >
                    <Copy size={12} />
                  </button>
                </div>
                <div className="hub-endpoint" style={{ height: 26 }}>
                  <div className="hub-endpoint-label">/openapi/</div>
                  <div
                    className="hub-endpoint-url"
                    title={serverOpenApiEndpoint}
                    style={{ maxWidth: 200 }}
                  >
                    {server.name}
                  </div>
                  <button
                    type="button"
                    className="hub-endpoint-copy"
                    onClick={(e) => {
                      e.stopPropagation();
                      void copyEndpoint(serverOpenApiEndpoint);
                    }}
                    title={t('common.copyOpenApiUrl')}
                  >
                    <Copy size={12} />
                  </button>
                </div>
              </div>
            </div>

            {/* Route Members status panel (#1961) */}
            {expandedTab === 'route' && server.routeStatus && (
              <div className="mt-2 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--hub-ink-2)]">
                    <span
                      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                        server.routeStatus.status === 'ok'
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
                      }`}
                    >
                      {server.routeStatus.status === 'ok'
                        ? t('server.route.statusOk', 'ok')
                        : t('server.route.statusBlockedByPrimary', 'error (blocked by primary)')}
                    </span>
                    <span className="hub-mono text-[11.5px] text-[var(--hub-ink-3)]">
                      X-MCP-Route
                      {server.routeStatus.defaultRoute
                        ? ` · ${t('server.route.defaultLabel', 'default')}: ${server.routeStatus.defaultRoute}`
                        : ''}
                    </span>
                    {server.routeStatus.checkedAt && (
                      <span className="text-[11px] text-[var(--hub-ink-3)]">
                        {t('server.route.lastChecked', 'Checked')}{' '}
                        {new Date(server.routeStatus.checkedAt).toLocaleTimeString(undefined, {
                          hour12: false,
                        })}
                      </span>
                    )}
                  </div>
                  {canManage && (
                    <button
                      type="button"
                      disabled={isRecheckingRoute}
                      onClick={async (e) => {
                        e.stopPropagation();
                        setIsRecheckingRoute(true);
                        try {
                          const res = await apiPost(
                            `/servers/${encodeURIComponent(server.name)}/route-check`,
                            {},
                          );
                          if (res?.success) {
                            showToast(
                              t('server.route.recheckSuccess', 'Route members re-checked'),
                              'success',
                            );
                            await onRefresh?.();
                          } else {
                            showToast(
                              res?.message ||
                                t('server.route.recheckError', 'Failed to re-check route members'),
                              'error',
                            );
                          }
                        } catch {
                          showToast(
                            t('server.route.recheckError', 'Failed to re-check route members'),
                            'error',
                          );
                        } finally {
                          setIsRecheckingRoute(false);
                        }
                      }}
                      className="hub-btn sm shrink-0"
                    >
                      {isRecheckingRoute
                        ? t('server.route.rechecking', 'Checking...')
                        : t('server.route.recheck', 'Re-check')}
                    </button>
                  )}
                </div>

                {server.routeStatus.status === 'error' && server.routeStatus.reason && (
                  <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300 break-words">
                    {server.routeStatus.reason}
                  </div>
                )}

                <div className="space-y-1.5">
                  {server.routeStatus.members.map((member) => {
                    const badgeClass =
                      member.status === 'ok'
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        : member.status === 'unavailable'
                          ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                          : 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300';
                    return (
                      <div
                        key={member.synonym}
                        className="rounded-md border border-[var(--hub-line)] bg-[var(--hub-surface)] px-3 py-2 text-xs space-y-1"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <span className="hub-mono font-medium text-[var(--hub-ink)]">
                              {member.synonym}
                            </span>
                            {member.isPrimary && (
                              <span className="hub-tag accent">
                                {t('server.route.primaryBadge', 'Primary')}
                              </span>
                            )}
                            {member.serverName && (
                              <span className="text-[var(--hub-ink-3)] truncate">
                                → {member.serverName}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span
                              className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${badgeClass}`}
                            >
                              {member.status}
                            </span>
                          </div>
                        </div>
                        {member.reason && (
                          <div className="text-[11.5px] text-[var(--hub-ink-3)] break-words">
                            {member.reason}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Context Footprint breakdown */}
            {expandedTab === 'cost' && cost?.connected && (
              <div className="mt-2 space-y-1">
                {[...cost.items].sort((a, b) => b.cost - a.cost).map((item) => (
                  <div
                    key={`${item.kind}:${item.name}`}
                    className="flex items-center justify-between hub-mono"
                    style={{ fontSize: 11.5, color: item.enabled ? 'var(--hub-ink-2)' : 'var(--hub-ink-3)' }}
                  >
                    <span className="truncate">{item.name}</span>
                    <span className="hub-num flex-shrink-0">{formatTokens(item.cost)}</span>
                  </div>
                ))}
              </div>
            )}

            {expandedTab === 'tools' && server.tools && (
              <div className="space-y-3 mt-2">
                {newTools.length > 0 && (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md"
                    style={{ background: 'var(--hub-accent-soft)', color: 'var(--hub-accent)', fontSize: 12 }}
                  >
                    <span>{t('server.newToolsSinceLastReview', { count: newTools.length })}</span>
                    <button
                      type="button"
                      className="hub-btn sm shrink-0"
                      onClick={(e) => {
                        e.stopPropagation();
                        acknowledgeNewTools();
                      }}
                    >
                      {t('server.markToolsSeen')}
                    </button>
                  </div>
                )}
                {server.tools.map((tool, index) => (
                  <ToolCard
                    key={index}
                    server={server.name}
                    tool={tool}
                    routeStatus={server.routeStatus}
                    serverTags={getServerTagList(server)}
                    isNew={newToolSet.has(upstreamToolName(server.name, tool.name, nameSeparator))}
                    readOnly={!canManage}
                    isStdioServer={isStdioServer}
                    serverHasStagingAdapter={serverHasStagingAdapter}
                    serverStagingAdapter={serverStagingAdapter}
                    onConfigureServerStaging={canManage ? () => onEdit(server, 'runtime') : undefined}
                    onToggle={handleToolToggle}
                    onDescriptionUpdate={handleToolDescriptionUpdate}
                    onTagsUpdate={handleToolTagsUpdate}
                    onFileStagingUpdate={onRefresh}
                    cost={cost?.items.find((i) => i.kind === 'tool' && i.name === tool.name)?.cost}
                  />
                ))}
              </div>
            )}
            {expandedTab === 'prompts' && server.prompts && (
              <div className="space-y-3 mt-2">
                {server.prompts.map((prompt, index) => (
                  <PromptCard
                    key={index}
                    server={server.name}
                    prompt={prompt}
                    readOnly={!canManage}
                    onToggle={handlePromptToggle}
                    onDescriptionUpdate={handlePromptDescriptionUpdate}
                    cost={cost?.items.find((i) => i.kind === 'prompt' && i.name === prompt.name)?.cost}
                  />
                ))}
              </div>
            )}
            {expandedTab === 'resources' && server.resources && (
              <div className="mt-2">
                {server.resources.length === 0 ? (
                  <div className="text-sm" style={{ color: 'var(--hub-ink-3)' }}>
                    {t('builtinResources.noResources')}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {server.resources.map((resource, index) => (
                      <ResourceCard
                        key={`${resource.uri}-${index}`}
                        resource={resource}
                        readOnly={!canManage}
                        onToggle={handleResourceToggle}
                        onDescriptionUpdate={handleResourceDescriptionUpdate}
                        cost={cost?.items.find((i) => i.kind === 'resource' && i.name === resource.uri)?.cost}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
            {browsingTemplates && (
              <ResourceTemplates
                serverName={server.name}
                onCountChange={(count, group) => {
                  setListedCount(count);
                  // Refresh the collapsed card only when its global count has changed.
                  if (!group && count !== null && count !== server.resourceTemplateCount) {
                    onRefresh?.();
                  }
                }}
              />
            )}
            {expandedTab === 'skills' && server.upstreamSkills && (
              <div className="mt-2 space-y-2">
                <div className="text-[11.5px]" style={{ color: 'var(--hub-ink-3)' }}>
                  {t('server.upstreamSkillsHint')}
                </div>
                {server.upstreamSkills.map((skill) => (
                  <div key={skill.uri} className="hub-card px-3 py-2">
                    <div className="hub-mono text-[12.5px] font-medium" style={{ color: 'var(--hub-ink)' }}>
                      {skill.name}
                    </div>
                    {skill.description && (
                      <div className="text-[12px] mt-0.5" style={{ color: 'var(--hub-ink-2)' }}>
                        {skill.description}
                      </div>
                    )}
                    <div
                      className="hub-mono text-[11px] mt-0.5 truncate"
                      style={{ color: 'var(--hub-ink-3)' }}
                      title={skill.uri}
                    >
                      {skill.uri}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {expandedTab === 'events' && server.upstreamEvents && (
              <div className="mt-2 space-y-2">
                <div className="text-[11.5px]" style={{ color: 'var(--hub-ink-3)' }}>
                  {t('server.upstreamEventsHint')}
                </div>
                {server.upstreamEvents.map((event) => (
                  <div key={event.name} className="hub-card px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="hub-mono text-[12.5px] font-medium" style={{ color: 'var(--hub-ink)' }}>
                        {event.name}
                      </span>
                      {event.delivery.map((mode) => (
                        <span key={mode} className="hub-tag text-[11px]">
                          {mode}
                        </span>
                      ))}
                    </div>
                    {event.description && (
                      <div className="text-[12px] mt-0.5" style={{ color: 'var(--hub-ink-2)' }}>
                        {event.description}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <CopyClientConfigDialog
        isOpen={clientConfigTarget !== null}
        target={clientConfigTarget}
        onClose={() => setClientConfigTarget(null)}
      />

      <DeleteDialog
        isOpen={showDeleteDialog}
        onClose={() => setShowDeleteDialog(false)}
        onConfirm={() => {
          onRemove(server.name);
          setShowDeleteDialog(false);
        }}
        serverName={server.name}
      />

      <ConfirmDialog
        isOpen={showReinstallDialog}
        onClose={() => setShowReinstallDialog(false)}
        onConfirm={() => {
          setShowReinstallDialog(false);
          handleReinstall();
        }}
        title={t('server.reinstall')}
        message={t('server.reinstallConfirm') || 'This will clear the package cache and re-download dependencies. The server will restart.'}
        confirmText={t('server.reinstall')}
        variant="warning"
      />

      <ConfirmDialog
        isOpen={showOAuthDisconnectDialog}
        onClose={() => setShowOAuthDisconnectDialog(false)}
        onConfirm={() => {
          setShowOAuthDisconnectDialog(false);
          handleOAuthDisconnect();
        }}
        title={t('server.disconnectOAuth')}
        message={t('server.disconnectOAuthConfirm') || 'This will revoke stored OAuth credentials where supported and require authorization again.'}
        confirmText={t('server.disconnectOAuth')}
        variant="warning"
      />
    </>
  );
};

export default ServerCard;
