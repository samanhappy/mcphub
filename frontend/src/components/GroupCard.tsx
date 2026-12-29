import VisibilityLabel from '@/components/ui/VisibilityLabel';
import { useAuth } from '@/contexts/AuthContext';
import { useState, useRef, useEffect, useId } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Store,
  Info,
  Trash2,
  Copy,
  Check,
  Link as LinkIcon,
  FileCode,
  Settings2,
  BookOpen,
  ChevronDown,
  ChevronRight,
  MessageSquare,
  FileText,
} from 'lucide-react';
import { Group, Server, IGroupServerConfig, GroupCost } from '@/types';
import DeleteDialog from '@/components/ui/DeleteDialog';
import CopyClientConfigDialog from '@/components/ui/CopyClientConfigDialog';
import {
  ACCESS_TOKEN_PLACEHOLDER,
  isMarketplaceGroup,
  type ClientSnippetTarget,
} from '@/utils/mcpClientSnippets';
import { copyText } from '@/utils/clipboard';
import { useToast } from '@/contexts/ToastContext';
import { usesMarketplaceOAuth } from '../../../src/utils/marketplaceBase';
import { useRuntimeSettings } from '@/hooks/useSettingsData';
import { useGroupSkillPreview } from '@/hooks/useGroupSkillPreview';
import type { BuiltinPublicationItem } from '@/hooks/useBuiltinCatalog';
import GroupSkillPreview from './GroupSkillPreview';
import type { GroupFormSection } from './GroupForm';
import type { HostedSkill } from '../../../src/types/hostedSkill';
import { formatTokens, percentSaved } from '@/utils/contextCost';

interface GroupCardProps {
  group: Group;
  pluginName: string;
  servers: Server[];
  onEdit: (group: Group, section: GroupFormSection) => void;
  onDelete: (groupId: string) => void;
  cost?: GroupCost;
  skills?: HostedSkill[];
  prompts?: BuiltinPublicationItem[];
  resources?: BuiltinPublicationItem[];
}

const getServerNames = (servers: string[] | IGroupServerConfig[]): string[] =>
  servers.map((server) => (typeof server === 'string' ? server : server.name));

const getServerConfig = (group: Group, serverName: string): IGroupServerConfig => {
  const server = group.servers.find((s) =>
    typeof s === 'string' ? s === serverName : s.name === serverName,
  );
  if (!server) return { name: serverName, tools: 'all', prompts: 'all', resources: 'all' };
  if (typeof server === 'string') {
    return { name: server, tools: 'all', prompts: 'all', resources: 'all' };
  }
  return server;
};

const getServerDisplayName = (group: Group, serverName: string): string => {
  const config = getServerConfig(group, serverName);
  return config.alias?.trim() || serverName;
};

const GroupCard = ({
  group,
  pluginName,
  servers,
  onEdit,
  onDelete,
  cost,
  skills,
  prompts,
  resources,
}: GroupCardProps) => {
  const { t } = useTranslation();
  const { auth } = useAuth();
  const canManage = !!auth.user && (auth.user.isAdmin || auth.user.username === group.owner);
  const skillsDelivery = group.skillsDelivery ?? 'native';
  const availableSkills =
    skills && (skillsDelivery === 'off' ? 0 : skills.filter((skill) => skill.enabled).length);
  const serverNames = getServerNames(group.servers);
  const groupServers = servers.filter((s) => serverNames.includes(s.name));
  // How many Skills these servers provide is known only after asking them.
  const servesUpstreamSkills =
    (skillsDelivery === 'native' || skillsDelivery === 'both') &&
    groupServers.some(
      (s) =>
        s.capabilitySummary?.skills &&
        s.config?.proxySkills !== false &&
        getServerConfig(group, s.name).skills?.length !== 0,
    );
  const linksToMcp = !!availableSkills || servesUpstreamSkills;
  const countGroupBuiltins = (items?: BuiltinPublicationItem[]) =>
    items?.filter(
      (item) =>
        item.enabled !== false && Array.isArray(item.groupIds) && item.groupIds.includes(group.id),
    ).length;
  const builtinNodes = [
    { kind: 'prompts', count: countGroupBuiltins(prompts), Icon: MessageSquare },
    { kind: 'resources', count: countGroupBuiltins(resources), Icon: FileText },
  ] as const;
  const skillNodeStatus =
    skillsDelivery === 'off'
      ? 'groups.skillsDeliveryOff'
      : skills?.length && !linksToMcp
        ? 'groups.allSkillsPaused'
        : undefined;
  const [showSkills, setShowSkills] = useState(false);
  const skillsId = useId();
  const skillsOpen = showSkills && linksToMcp;
  const { retry: retrySkills, ...skillPreview } = useGroupSkillPreview(
    group.id,
    skillsOpen,
    JSON.stringify([
      group.servers,
      skillsDelivery,
      skills?.map(({ id, version, enabled }) => [id, version, enabled]),
      groupServers.map((s) => [s.name, s.status, s.config?.proxySkills]),
    ]),
  );
  const { showToast } = useToast();
  const { installConfig, nameSeparator, routingConfig, oauthServerConfig } = useRuntimeSettings();
  const baseUrl = installConfig?.baseUrl?.replace(/\/+$/, '') || '';

  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [clientConfigTarget, setClientConfigTarget] = useState<ClientSnippetTarget | null>(null);
  const [copied, setCopied] = useState(false);
  const [showCopyDropdown, setShowCopyDropdown] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handle = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowCopyDropdown(false);
      }
    };
    document.addEventListener('mousedown', handle);
    return () => document.removeEventListener('mousedown', handle);
  }, []);

  const doCopy = async (text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopied(true);
      setShowCopyDropdown(false);
      showToast(t('common.copySuccess') || 'Copied', 'success');
      setTimeout(() => setCopied(false), 1500);
    } else {
      showToast(t('common.copyFailed') || 'Copy failed', 'error');
    }
  };

  const groupEndpoint = `${baseUrl}/mcp/${group.name}`;
  // Only the client-config dialog needs a URL-encoded path segment: group names
  // may contain spaces/CJK, and the generated client snippets must be valid URLs.
  // The raw groupEndpoint above is intentionally left as-is for the legacy
  // "Copy URL" actions.
  const clientConfigEndpoint = `${baseUrl}/mcp/${encodeURIComponent(group.name)}`;
  const openApiRouteName = routingConfig.enableGroupNameRoute ? group.name : group.id;
  const groupOpenApiEndpoint = `${baseUrl}/openapi/${encodeURIComponent(openApiRouteName)}`;

  const tally = (server: Server) => {
    const cfg = getServerConfig(group, server.name);
    const prefix = `${server.name}${nameSeparator}`;
    const allTools = server.tools || [];
    const allPrompts = server.prompts || [];
    const allResources = server.resources || [];

    const visibleTools = Array.isArray(cfg.tools)
      ? allTools.filter((t) => {
          if (t.enabled === false) return false;
          const short = t.name.startsWith(prefix) ? t.name.slice(prefix.length) : t.name;
          return cfg.tools!.includes(short);
        }).length
      : allTools.filter((t) => t.enabled !== false).length;
    const visiblePrompts = Array.isArray(cfg.prompts)
      ? allPrompts.filter((p) => {
          if (p.enabled === false) return false;
          const short = p.name.startsWith(prefix) ? p.name.slice(prefix.length) : p.name;
          return cfg.prompts!.includes(short);
        }).length
      : allPrompts.filter((p) => p.enabled !== false).length;
    const visibleResources = Array.isArray(cfg.resources)
      ? allResources.filter((r) => r.enabled !== false && cfg.resources!.includes(r.uri)).length
      : allResources.filter((r) => r.enabled !== false).length;

    return {
      visibleTools,
      totalTools: allTools.length,
      visiblePrompts,
      totalPrompts: allPrompts.length,
      visibleResources,
      totalResources: allResources.length,
    };
  };

  const totalVisibleTools = groupServers.reduce((acc, s) => acc + tally(s).visibleTools, 0);

  const costId = useId();
  const saved = cost?.smartRouting ? percentSaved(cost.direct.exposed, cost.smartRouting.base) : 0;
  const counts = (
    <span className="tabular-nums">
      {groupServers.length} {t('common.countServer', { count: groupServers.length })} ·{' '}
      {totalVisibleTools} {t('common.countTool', { count: totalVisibleTools })}
    </span>
  );

  const skillNode = (
    <>
      <span className="group-route-marker text-[var(--hub-ink-3)]">
        <BookOpen size={12} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1 truncate">{t('skills.title')}</span>
      <span className="group-route-value">
        {skillNodeStatus ? (
          <>
            {skills?.length ? `0/${skills.length} · ` : ''}
            {t(skillNodeStatus)}
          </>
        ) : servesUpstreamSkills ? (
          (skillPreview.preview?.skills.length ?? t('groups.viewSkills'))
        ) : skills?.length ? (
          t('groups.skillsAvailableCount', { available: availableSkills, linked: skills.length })
        ) : (
          availableSkills
        )}
      </span>
      {linksToMcp && (
        <>
          <span className="group-route-value">MCP</span>
          {skillsOpen ? (
            <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight size={12} className="shrink-0" aria-hidden="true" />
          )}
        </>
      )}
    </>
  );

  return (
    <div className="hub-card flex flex-col overflow-visible">
      {/* Header */}
      <div
        className="flex items-start gap-3 px-4 py-3"
        style={{ borderBottom: '1px solid var(--hub-line-2)' }}
      >
        <div className="flex-1 min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span
              title={group.id}
              className="wrap-anywhere"
              style={{ fontSize: 15, fontWeight: 600, letterSpacing: '-0.015em' }}
            >
              {group.name}
            </span>
            {group.visibility ? (
              <VisibilityLabel visibility={group.visibility} />
            ) : (
              <span
                className="text-xs text-[var(--hub-ink-3)]"
                title={t('groups.legacyVisibilityHint')}
              >
                {t('groups.legacyVisibility')}
              </span>
            )}
          </div>
          {group.description && (
            <div
              className="wrap-anywhere"
              style={{ fontSize: 12.5, color: 'var(--hub-ink-3)', marginTop: 2 }}
            >
              {group.description}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1" ref={dropdownRef}>
          <div className="relative">
            <button
              onClick={() => setShowCopyDropdown((v) => !v)}
              className="hub-icon-btn sm"
              title={t('common.copy')}
            >
              {copied ? <Check size={13} className="text-[var(--hub-ok)]" /> : <Copy size={13} />}
            </button>
            {showCopyDropdown && (
              <div
                className="absolute top-full right-0 mt-1 z-20 hub-card"
                style={{ minWidth: 160, padding: 4 }}
              >
                <button
                  onClick={() => doCopy(group.id)}
                  className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                >
                  <Copy size={12} /> {t('common.copyId')}
                </button>
                <button
                  onClick={() => doCopy(groupEndpoint)}
                  className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                >
                  <LinkIcon size={12} /> {t('common.copyUrl')}
                </button>
                <button
                  onClick={() => doCopy(groupOpenApiEndpoint)}
                  className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                >
                  <LinkIcon size={12} /> {t('common.copyOpenApiUrl')}
                </button>
                <button
                  onClick={() => {
                    setShowCopyDropdown(false);
                    setClientConfigTarget({
                      name: group.name,
                      url: clientConfigEndpoint,
                      headers: { Authorization: `Bearer ${ACCESS_TOKEN_PLACEHOLDER}` },
                    });
                  }}
                  className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                >
                  <FileCode size={12} /> {t('clientConfig.menuItem')}
                </button>
              </div>
            )}
          </div>
          {canManage && (
            <button
              onClick={() => setShowDeleteDialog(true)}
              className="hub-icon-btn sm danger"
              title={t('groups.delete')}
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="group-route flex flex-1">
        <div className="group-route-diagram grid flex-1 items-center px-4 py-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            {groupServers.map((s) => {
              const tn = tally(s);
              return (
                <div key={s.name} className="group-route-node">
                  <span className="group-route-marker">
                    <span
                      className="inline-block flex-shrink-0"
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 50,
                        background:
                          s.status === 'connected'
                            ? 'var(--hub-ok)'
                            : s.status === 'connecting'
                              ? 'var(--hub-warn)'
                              : 'var(--hub-err)',
                      }}
                    />
                  </span>
                  <span className="hub-mono truncate flex-1">
                    <span title={s.name}>{getServerDisplayName(group, s.name)}</span>
                  </span>
                  <span className="group-route-value hub-mono">
                    {tn.visibleTools}/{tn.totalTools} tools
                  </span>
                </div>
              );
            })}
            {linksToMcp ? (
              <button
                type="button"
                className="group-route-node rounded-md text-left hover:bg-[var(--hub-surface-hover)]"
                aria-expanded={skillsOpen}
                aria-controls={skillsId}
                onClick={() => setShowSkills((open) => !open)}
              >
                {skillNode}
              </button>
            ) : !!skills?.length || skillNodeStatus ? (
              <div className="group-route-node">{skillNode}</div>
            ) : null}
            {!groupServers.length &&
              !skills?.length &&
              !skillNodeStatus &&
              !builtinNodes.some((node) => node.count) && (
                <span className="text-xs text-[var(--hub-ink-3)]">{t('groups.noServers')}</span>
              )}
            {builtinNodes.map(
              ({ kind, count, Icon }) =>
                !!count && (
                  <div key={kind} className="group-route-node">
                    <span className="group-route-marker text-[var(--hub-ink-3)]">
                      <Icon size={12} aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1 wrap-anywhere">{t(`pages.${kind}.title`)}</span>
                    <span className="group-route-value hub-mono">{count}</span>
                    <span className="group-route-value">MCP</span>
                  </div>
                ),
            )}
          </div>

          <div className="min-w-0 divide-y divide-[var(--hub-line)] overflow-hidden rounded-md border border-[var(--hub-line)] bg-[var(--hub-bg-2)]">
            {(
              [
                ['mcp', group.name, groupEndpoint, 'common.copyUrl'],
                ['openapi', openApiRouteName, groupOpenApiEndpoint, 'common.copyOpenApiUrl'],
              ] as const
            ).map(([type, name, endpoint, copyLabel]) => (
              <div
                key={type}
                className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-1"
              >
                <span className="hub-mono min-w-0 wrap-anywhere text-xs text-[var(--hub-ink-3)]">
                  /{type}/<b className="text-[var(--hub-ink)]">{name}</b>
                </span>
                <button
                  type="button"
                  className="hub-icon-btn sm shrink-0"
                  title={t(copyLabel)}
                  aria-label={t(copyLabel)}
                  onClick={() => doCopy(endpoint)}
                >
                  <Copy size={13} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>

      {skillsOpen && (
        <GroupSkillPreview
          {...skillPreview}
          id={skillsId}
          serverLabel={(name) => getServerDisplayName(group, name)}
          onRetry={retrySkills}
        />
      )}

      {/* Footer */}
      <div
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2"
        style={{
          borderTop: '1px solid var(--hub-line-2)',
          fontSize: 12,
          color: 'var(--hub-ink-3)',
        }}
      >
        <div>
          {cost ? (
            <>
              <button
                type="button"
                popoverTarget={costId}
                title={t('cost.totalFootprint')}
                className="flex items-center gap-1.5 py-1 hover:text-[var(--hub-ink)]"
              >
                <Info size={13} aria-hidden="true" />
                {counts}
                <span className="sr-only"> · {t('cost.totalFootprint')}</span>
              </button>
              <div
                id={costId}
                popover="auto"
                className="hub-card group-cost-popover p-3 text-xs text-[var(--hub-ink-2)] shadow-lg"
              >
                <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 tabular-nums">
                  <dt title={t('cost.estimate')}>{t('cost.totalFootprint')}</dt>
                  <dd className="text-right">
                    {formatTokens(cost.direct.exposed)}/{formatTokens(cost.direct.gross)}
                  </dd>
                  {cost.smartRouting && (
                    <>
                      <dt>{t('cost.smartRouting')}</dt>
                      <dd className="text-right">
                        {formatTokens(cost.smartRouting.base)}
                        {saved > 0 && (
                          <span className="ml-1.5 text-[var(--hub-ok)]">
                            {t('cost.saved', { percent: saved })}
                          </span>
                        )}
                      </dd>
                      <dt title={t('cost.smartRoutingPdHint')}>{t('cost.smartRoutingPd')}</dt>
                      <dd className="text-right">
                        {formatTokens(cost.smartRouting.progressiveDisclosure)}
                      </dd>
                    </>
                  )}
                </dl>
                {cost.connectedCount < cost.totalCount && (
                  <div className="mt-2 text-[var(--hub-ink-3)]">
                    {t('cost.connectedOf', {
                      connected: cost.connectedCount,
                      total: cost.totalCount,
                    })}
                  </div>
                )}
              </div>
            </>
          ) : (
            counts
          )}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {isMarketplaceGroup(group.id) && (
            <button
              type="button"
              className="hub-btn sm"
              aria-haspopup="dialog"
              onClick={() =>
                setClientConfigTarget({
                  name: group.name,
                  marketplace: {
                    pluginName,
                    baseUrl: installConfig?.baseUrlConfigured === false ? '' : baseUrl,
                    groupId: group.id,
                    header: routingConfig.bearerAuthHeaderName,
                    oauth:
                      installConfig?.marketplaceOAuth ??
                      usesMarketplaceOAuth(routingConfig.bearerAuthHeaderName, oauthServerConfig),
                    bearerEnabled: routingConfig.enableBearerAuth,
                  },
                })
              }
            >
              <Store size={13} aria-hidden="true" />
              {t('clientConfig.marketplaceButton')}
            </button>
          )}
          {canManage && (
            <button
              className="hub-btn sm"
              onClick={(event) => {
                event.currentTarget.focus();
                onEdit(group, 'servers');
              }}
            >
              <Settings2 size={13} aria-hidden="true" />
              {t('groups.configure')}
            </button>
          )}
        </div>
      </div>

      <CopyClientConfigDialog
        isOpen={clientConfigTarget !== null}
        target={
          clientConfigTarget?.marketplace
            ? {
                ...clientConfigTarget,
                marketplace: { ...clientConfigTarget.marketplace, pluginName },
              }
            : clientConfigTarget
        }
        onClose={() => setClientConfigTarget(null)}
      />

      <DeleteDialog
        isOpen={showDeleteDialog}
        onClose={() => setShowDeleteDialog(false)}
        onConfirm={() => {
          onDelete(group.id);
          setShowDeleteDialog(false);
        }}
        serverName={group.name}
        isGroup={true}
      />
    </div>
  );
};

export default GroupCard;
