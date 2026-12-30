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
  Code2,
  Settings2,
  BookOpen,
  MessageSquare,
  FileText,
  Wrench,
  Terminal,
} from 'lucide-react';
import { Group, Server, IGroupServerConfig, GroupCost } from '@/types';
import DeleteDialog from '@/components/ui/DeleteDialog';
import CopyClientConfigDialog from '@/components/ui/CopyClientConfigDialog';
import CapabilityBadges from '@/components/CapabilityBadges';
import {
  ACCESS_TOKEN_PLACEHOLDER,
  isMarketplaceGroup,
  type ClientSnippetTarget,
} from '@/utils/mcpClientSnippets';
import { copyText } from '@/utils/clipboard';
import { useToast } from '@/contexts/ToastContext';
import { usesMarketplaceOAuth } from '../../../src/utils/marketplaceBase';
import { useRuntimeSettings } from '@/hooks/useSettingsData';
import type { BuiltinPublicationItem } from '@/hooks/useBuiltinCatalog';
import type { GroupFormSection } from './GroupForm';
import type { HostedSkill } from '../../../src/types/hostedSkill';
import { formatTokens, percentSaved } from '@/utils/contextCost';
import { servesSkill, serverSkillItems } from '@/utils/groupServerSkills';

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

const MAX_VISIBLE_SERVERS = 4;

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
  const activeServers = groupServers.filter(
    (s) => s.enabled !== false && s.status === 'connected',
  );
  // How many Skills these servers provide is known only after asking them.
  const servesUpstreamSkills =
    (skillsDelivery === 'native' || skillsDelivery === 'both') &&
    groupServers.some(
      (s) =>
        s.enabled !== false &&
        s.capabilitySummary?.skills &&
        s.config?.proxySkills !== false &&
        getServerConfig(group, s.name).skills?.length !== 0,
    );
  const linksToMcp = !!availableSkills || servesUpstreamSkills;

  const countGroupBuiltins = (items?: BuiltinPublicationItem[]) => {
    if (!items) return { enabled: 0, paused: 0 };
    let enabled = 0;
    let paused = 0;
    for (const item of items) {
      if (!Array.isArray(item.groupIds) || !item.groupIds.includes(group.id)) continue;
      if (item.enabled === false) paused++;
      else enabled++;
    }
    return { enabled, paused };
  };

  const builtinPrompts = countGroupBuiltins(prompts);
  const builtinResources = countGroupBuiltins(resources);

  const skillNodeStatus =
    skillsDelivery === 'off'
      ? 'groups.skillsDeliveryOff'
      : skills?.length && !linksToMcp
        ? 'groups.allSkillsPaused'
        : undefined;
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

  // Encode group name path segments so names with spaces or CJK copy as valid URLs.
  const encodedGroupEndpoint = `${baseUrl}/mcp/${encodeURIComponent(group.name)}`;
  const openApiRouteName = routingConfig.enableGroupNameRoute ? group.name : group.id;
  const groupOpenApiEndpoint = `${baseUrl}/openapi/${encodeURIComponent(openApiRouteName)}`;

  const openClientConfig = () => {
    setShowCopyDropdown(false);
    setClientConfigTarget({
      name: group.name,
      url: encodedGroupEndpoint,
      headers: { Authorization: `Bearer ${ACCESS_TOKEN_PLACEHOLDER}` },
    });
  };

  const tally = (server: Server) => {
    const cfg = getServerConfig(group, server.name);
    const prefix = `${server.name}${nameSeparator}`;
    const allTools = server.tools || [];
    const allPrompts = server.prompts || [];
    const allResources = server.resources || [];
    const upstreamSkillsServed = skillsDelivery === 'native' || skillsDelivery === 'both';

    const visibleTools = Array.isArray(cfg.tools)
      ? allTools.filter((tool) => {
          if (tool.enabled === false) return false;
          const short = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
          return cfg.tools!.includes(short);
        }).length
      : allTools.filter((tool) => tool.enabled !== false).length;
    const visiblePrompts = Array.isArray(cfg.prompts)
      ? allPrompts.filter((prompt) => {
          if (prompt.enabled === false) return false;
          const short = prompt.name.startsWith(prefix)
            ? prompt.name.slice(prefix.length)
            : prompt.name;
          return cfg.prompts!.includes(short);
        }).length
      : allPrompts.filter((prompt) => prompt.enabled !== false).length;
    const visibleResources = Array.isArray(cfg.resources)
      ? allResources.filter((r) => r.enabled !== false && cfg.resources!.includes(r.uri)).length
      : allResources.filter((r) => r.enabled !== false).length;
    const visibleSkills =
      upstreamSkillsServed && server.config?.proxySkills !== false
        ? serverSkillItems(server, cfg.skills).filter(({ value }) => servesSkill(cfg, value)).length
        : 0;

    return {
      visibleTools,
      totalTools: allTools.length,
      visiblePrompts,
      totalPrompts: allPrompts.length,
      visibleResources,
      totalResources: allResources.length,
      visibleSkills,
    };
  };

  const upstreamTotals = groupServers.reduce(
    (acc, server) => {
      if (server.enabled === false) return acc;
      const counts = tally(server);
      acc.tools += counts.visibleTools;
      acc.prompts += counts.visiblePrompts;
      acc.resources += counts.visibleResources;
      acc.skills += counts.visibleSkills;
      return acc;
    },
    { tools: 0, prompts: 0, resources: 0, skills: 0 },
  );

  const builtinSkillCount = availableSkills ?? 0;
  const totalVisibleTools = upstreamTotals.tools;
  const totalVisiblePrompts = upstreamTotals.prompts + builtinPrompts.enabled;
  const totalVisibleResources = upstreamTotals.resources + builtinResources.enabled;
  const totalVisibleSkills = upstreamTotals.skills + builtinSkillCount;
  const hasBuiltinRow =
    builtinPrompts.enabled > 0 || builtinResources.enabled > 0 || builtinSkillCount > 0;

  // Aggregate read-only 2026 MCP extension signals from active upstream members.
  const hasApps = activeServers.some((s) => s.capabilitySummary?.apps);
  const hasTasks = activeServers.some((s) => s.capabilitySummary?.tasks);
  const hasEvents = activeServers.some((s) => s.capabilitySummary?.events);

  const showSkillPill = linksToMcp || !!skills?.length || !!skillNodeStatus;
  const hasCoreSurface =
    totalVisibleTools > 0 ||
    totalVisiblePrompts > 0 ||
    totalVisibleResources > 0 ||
    builtinPrompts.paused > 0 ||
    builtinResources.paused > 0 ||
    showSkillPill ||
    groupServers.length > 0;
  const hasExtensionBadges = hasApps || hasTasks || hasEvents;
  const hasAnyCapability = hasCoreSurface || hasExtensionBadges;

  const visibleServers = groupServers.slice(0, MAX_VISIBLE_SERVERS);
  const hiddenServers = groupServers.slice(MAX_VISIBLE_SERVERS);

  const costId = useId();
  const saved = cost?.smartRouting ? percentSaved(cost.direct.exposed, cost.smartRouting.base) : 0;

  const hasCostEstimate = Boolean(cost && (cost.direct.exposed > 0 || groupServers.length > 0));

  const footerSummary = (
    <span className="tabular-nums">
      {groupServers.length > 0 ? (
        <>
          {t('groups.onlineRatio', {
            online: activeServers.length,
            total: groupServers.length,
          })}
          {hasCostEstimate && cost && (
            <>
              {' · ~'}
              {formatTokens(cost.direct.exposed)} tokens
              {saved > 0 && (
                <span className="ml-1.5 text-[var(--hub-ok)]">
                  {t('cost.saved', { percent: saved })}
                </span>
              )}
            </>
          )}
        </>
      ) : hasCostEstimate && cost ? (
        <>
          ~{formatTokens(cost.direct.exposed)} tokens
        </>
      ) : (
        <>
          0 {t('common.countServer', { count: 0 })}
        </>
      )}
    </span>
  );

  const skillStatusDetail = skillNodeStatus ? (
    <>
      {skills?.length ? `0/${skills.length} · ` : ''}
      {t(skillNodeStatus)}
    </>
  ) : null;

  const promptsBreakdownTitle =
    builtinPrompts.enabled > 0 || upstreamTotals.prompts > 0
      ? t('groups.sourceBreakdown', {
          upstream: upstreamTotals.prompts,
          builtin: builtinPrompts.enabled,
        })
      : undefined;

  const resourcesBreakdownTitle =
    builtinResources.enabled > 0 || upstreamTotals.resources > 0
      ? t('groups.sourceBreakdown', {
          upstream: upstreamTotals.resources,
          builtin: builtinResources.enabled,
        })
      : undefined;

  const skillsBreakdownTitle =
    builtinSkillCount > 0 || upstreamTotals.skills > 0
      ? t('groups.sourceBreakdown', {
          upstream: upstreamTotals.skills,
          builtin: builtinSkillCount,
        })
      : undefined;

  return (
    <div className="hub-card flex flex-col overflow-visible">
      {/* Zone 1: Identity & Governance Header */}
      <div
        className="flex items-center gap-3 px-4 py-3"
        style={{ borderBottom: '1px solid var(--hub-line-2)' }}
      >
        <div className="flex-1 min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span
              title={group.description ? `${group.id} · ${group.description}` : group.id}
              className="wrap-anywhere"
              style={{ fontSize: 15, fontWeight: 600, letterSpacing: '-0.018em' }}
            >
              {group.name}
            </span>
            {group.visibility ? (
              <VisibilityLabel visibility={group.visibility} />
            ) : canManage ? (
              <button
                type="button"
                className="text-xs font-medium text-amber-600 dark:text-amber-400 hover:underline"
                title={t('groups.legacyVisibilityHint')}
                onClick={(event) => {
                  event.currentTarget.focus();
                  onEdit(group, 'general');
                }}
              >
                {t('groups.legacyVisibility')}
              </button>
            ) : (
              <span
                className="text-xs text-[var(--hub-ink-3)]"
                title={t('groups.legacyVisibilityHint')}
              >
                {t('groups.legacyVisibility')}
              </span>
            )}
            {group.instructions?.trim() && (
              <span
                className="group-cap-pill muted"
                title={group.instructions.trim()}
              >
                <Terminal size={11} aria-hidden="true" />
                <span>{t('groups.instructionsBadge')}</span>
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-0.5 shrink-0" ref={dropdownRef}>
          <button
            type="button"
            onClick={openClientConfig}
            className="hub-icon-btn sm"
            title={t('clientConfig.menuItem')}
            aria-label={t('clientConfig.menuItem')}
          >
            <Code2 size={14} aria-hidden="true" />
          </button>
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowCopyDropdown((v) => !v)}
              className="hub-icon-btn sm"
              title={t('common.copy')}
              aria-label={t('common.copy')}
            >
              {copied ? <Check size={13} className="text-[var(--hub-ok)]" /> : <Copy size={13} />}
            </button>
            {showCopyDropdown && (
              <div
                className="absolute top-full right-0 mt-1 z-20 hub-card"
                style={{ minWidth: 160, padding: 4 }}
              >
                <button
                  type="button"
                  onClick={() => doCopy(group.id)}
                  className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                >
                  <Copy size={12} /> {t('common.copyId')}
                </button>
                <button
                  type="button"
                  onClick={() => doCopy(encodedGroupEndpoint)}
                  className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                >
                  <LinkIcon size={12} /> {t('common.copyUrl')}
                </button>
                <button
                  type="button"
                  onClick={() => doCopy(groupOpenApiEndpoint)}
                  className="flex items-center gap-2 w-full px-2.5 py-1.5 text-[13px] rounded-md hover:bg-[var(--hub-surface-hover)] text-left"
                >
                  <LinkIcon size={12} /> {t('common.copyOpenApiUrl')}
                </button>
              </div>
            )}
          </div>
          {canManage && (
            <>
              <span
                className="mx-0.5 h-3.5 w-px bg-[var(--hub-line)]"
                aria-hidden="true"
              />
              <button
                type="button"
                onClick={() => setShowDeleteDialog(true)}
                className="hub-icon-btn sm danger"
                title={t('groups.delete')}
                aria-label={t('groups.delete')}
              >
                <Trash2 size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Zone 2: Unified Capability Surface (Single Row) + Upstream Sources & Endpoints */}
      <div className="flex flex-1 flex-col gap-3 px-4 py-3">
        {hasAnyCapability && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
            {hasCoreSurface && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {(totalVisibleTools > 0 || groupServers.length > 0) && (
                  <span className="inline-flex items-center gap-1.5 text-[var(--hub-ink)] tabular-nums">
                    <Wrench size={12} className="text-[var(--hub-ink-3)]" aria-hidden="true" />
                    <strong className="font-semibold">{totalVisibleTools}</strong>
                    <span className="lowercase text-[var(--hub-ink-2)]">
                      {t('common.countTool', { count: totalVisibleTools })}
                    </span>
                  </span>
                )}
                {(totalVisiblePrompts > 0 || builtinPrompts.paused > 0) && (
                  <span
                    className="inline-flex items-center gap-1.5 text-[var(--hub-ink)] tabular-nums"
                    title={promptsBreakdownTitle}
                  >
                    <MessageSquare size={12} className="text-[var(--hub-ink-3)]" aria-hidden="true" />
                    <strong className="font-semibold">{totalVisiblePrompts}</strong>
                    <span className="lowercase text-[var(--hub-ink-2)]">
                      {t('groups.promptsCountLabel', { count: totalVisiblePrompts })}
                    </span>
                    {builtinPrompts.paused > 0 && (
                      <span className="text-[11px] text-[var(--hub-ink-3)]">
                        ({t('groups.pausedCount', { count: builtinPrompts.paused })})
                      </span>
                    )}
                  </span>
                )}
                {(totalVisibleResources > 0 || builtinResources.paused > 0) && (
                  <span
                    className="inline-flex items-center gap-1.5 text-[var(--hub-ink)] tabular-nums"
                    title={resourcesBreakdownTitle}
                  >
                    <FileText size={12} className="text-[var(--hub-ink-3)]" aria-hidden="true" />
                    <strong className="font-semibold">{totalVisibleResources}</strong>
                    <span className="lowercase text-[var(--hub-ink-2)]">
                      {t('groups.resourcesCountLabel', { count: totalVisibleResources })}
                    </span>
                    {builtinResources.paused > 0 && (
                      <span className="text-[11px] text-[var(--hub-ink-3)]">
                        ({t('groups.pausedCount', { count: builtinResources.paused })})
                      </span>
                    )}
                  </span>
                )}
                {showSkillPill &&
                  (linksToMcp ? (
                    canManage ? (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1.5 text-[var(--hub-ink)] tabular-nums transition-colors hover:text-[var(--hub-accent)]"
                        title={skillsBreakdownTitle ?? t('groups.configure')}
                        onClick={(event) => {
                          event.currentTarget.focus();
                          onEdit(group, 'skills');
                        }}
                      >
                        <BookOpen size={12} className="text-[var(--hub-ink-3)]" aria-hidden="true" />
                        <strong className="font-semibold">{totalVisibleSkills}</strong>
                        <span className="lowercase text-[var(--hub-ink-2)]">
                          {t('groups.skillsCountLabel', { count: totalVisibleSkills })}
                        </span>
                      </button>
                    ) : (
                      <span
                        className="inline-flex items-center gap-1.5 text-[var(--hub-ink)] tabular-nums"
                        title={skillsBreakdownTitle}
                      >
                        <BookOpen size={12} className="text-[var(--hub-ink-3)]" aria-hidden="true" />
                        <strong className="font-semibold">{totalVisibleSkills}</strong>
                        <span className="lowercase text-[var(--hub-ink-2)]">
                          {t('groups.skillsCountLabel', { count: totalVisibleSkills })}
                        </span>
                      </span>
                    )
                  ) : canManage ? (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 text-[var(--hub-ink-3)] tabular-nums transition-colors hover:text-[var(--hub-ink)]"
                      title={t('groups.configure')}
                      onClick={(event) => {
                        event.currentTarget.focus();
                        onEdit(group, skillsDelivery === 'off' ? 'general' : 'skills');
                      }}
                    >
                      <BookOpen size={12} aria-hidden="true" />
                      <strong className="font-semibold text-[var(--hub-ink-2)]">0</strong>
                      <span className="lowercase">
                        {t('groups.skillsCountLabel', { count: 0 })}
                      </span>
                      {skillStatusDetail && (
                        <span className="text-[11px]">({skillStatusDetail})</span>
                      )}
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-[var(--hub-ink-3)] tabular-nums">
                      <BookOpen size={12} aria-hidden="true" />
                      <strong className="font-semibold text-[var(--hub-ink-2)]">0</strong>
                      <span className="lowercase">
                        {t('groups.skillsCountLabel', { count: 0 })}
                      </span>
                      {skillStatusDetail && (
                        <span className="text-[11px]">({skillStatusDetail})</span>
                      )}
                    </span>
                  ))}
              </div>
            )}

            {hasCoreSurface && hasExtensionBadges && (
              <span
                className="h-3.5 w-px bg-[var(--hub-line)] shrink-0"
                aria-hidden="true"
              />
            )}

            {hasExtensionBadges && (
              <div className="group-ext-row flex flex-wrap items-center gap-1.5">
                <CapabilityBadges apps={hasApps} tasks={hasTasks} events={hasEvents} />
              </div>
            )}
          </div>
        )}

        <div className="group-route">
          <div className="group-route-diagram grid">
            <div className="flex min-w-0 flex-col gap-0.5">
              {visibleServers.map((s) => {
                const isDisabled = s.enabled === false;
                const isConnected = !isDisabled && s.status === 'connected';
                const isConnecting = !isDisabled && s.status === 'connecting';
                const tn = tally(s);
                return (
                  <div
                    key={s.name}
                    className={`group-route-node ${isDisabled ? 'opacity-60' : ''}`}
                  >
                    <span className="group-route-marker">
                      {isDisabled ? (
                        <span
                          className="inline-block flex-shrink-0"
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 50,
                            border: '1.5px solid var(--hub-ink-3)',
                          }}
                        />
                      ) : (
                        <span
                          className="inline-block flex-shrink-0"
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 50,
                            background: isConnected
                              ? 'var(--hub-ok)'
                              : isConnecting
                                ? 'var(--hub-warn)'
                                : 'var(--hub-err)',
                          }}
                        />
                      )}
                    </span>
                    <span className="hub-mono truncate flex-1">
                      <span title={s.name}>{getServerDisplayName(group, s.name)}</span>
                    </span>
                    {isDisabled ? (
                      <span className="group-route-value">{t('server.disabled')}</span>
                    ) : isConnected ? (
                      <span className="group-route-value hub-mono inline-flex items-center gap-2">
                        <span
                          className="inline-flex items-center gap-0.5"
                          title={t('server.tools')}
                        >
                          <Wrench size={11} aria-hidden="true" />
                          {tn.visibleTools}/{tn.totalTools}
                        </span>
                        {tn.visiblePrompts > 0 && (
                          <span
                            className="inline-flex items-center gap-0.5"
                            title={t('nav.prompts')}
                          >
                            <MessageSquare size={11} aria-hidden="true" />
                            {tn.visiblePrompts}
                          </span>
                        )}
                        {tn.visibleResources > 0 && (
                          <span
                            className="inline-flex items-center gap-0.5"
                            title={t('nav.resources')}
                          >
                            <FileText size={11} aria-hidden="true" />
                            {tn.visibleResources}
                          </span>
                        )}
                        {tn.visibleSkills > 0 && (
                          <span
                            className="inline-flex items-center gap-0.5"
                            title={t('skills.title')}
                          >
                            <BookOpen size={11} aria-hidden="true" />
                            {tn.visibleSkills}
                          </span>
                        )}
                      </span>
                    ) : isConnecting ? (
                      <span className="group-route-value">{t('status.connecting')}</span>
                    ) : (
                      <span className="group-route-value err">
                        {t('status.offline')}
                      </span>
                    )}
                  </div>
                );
              })}
              {hiddenServers.length > 0 && (
                <div
                  className="group-route-node text-[var(--hub-ink-3)]"
                  title={hiddenServers.map((s) => getServerDisplayName(group, s.name)).join(', ')}
                >
                  <span className="text-xs">
                    {t('groups.moreServers', { count: hiddenServers.length })}
                  </span>
                </div>
              )}
              {hasBuiltinRow && (
                <div className="group-route-node">
                  <span className="group-route-marker">
                    <span
                      className="inline-block flex-shrink-0"
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 2,
                        background: 'var(--hub-accent)',
                      }}
                    />
                  </span>
                  <span className="truncate flex-1 font-medium text-[var(--hub-ink-2)]">
                    {t('groups.builtinSource')}
                  </span>
                  <span className="group-route-value hub-mono inline-flex items-center gap-2">
                    {builtinPrompts.enabled > 0 && (
                      <span
                        className="inline-flex items-center gap-0.5"
                        title={t('pages.prompts.title')}
                      >
                        <MessageSquare size={11} aria-hidden="true" />
                        {builtinPrompts.enabled}
                      </span>
                    )}
                    {builtinResources.enabled > 0 && (
                      <span
                        className="inline-flex items-center gap-0.5"
                        title={t('pages.resources.title')}
                      >
                        <FileText size={11} aria-hidden="true" />
                        {builtinResources.enabled}
                      </span>
                    )}
                    {builtinSkillCount > 0 && (
                      <span
                        className="inline-flex items-center gap-0.5"
                        title={t('groups.builtinSkills')}
                      >
                        <BookOpen size={11} aria-hidden="true" />
                        {builtinSkillCount}
                      </span>
                    )}
                  </span>
                </div>
              )}
              {groupServers.length === 0 && !hasBuiltinRow && (
                <span className="py-1 text-xs text-[var(--hub-ink-3)]">
                  {hasAnyCapability
                    ? t('groups.standaloneCapabilitiesOnly')
                    : t('groups.noCapabilities')}
                </span>
              )}
            </div>

            <div className="min-w-0 divide-y divide-[var(--hub-line)] overflow-hidden rounded-lg border border-[var(--hub-line)] bg-[var(--hub-bg-2)]">
              {(
                [
                  ['mcp', group.name, encodedGroupEndpoint, 'common.copyUrl'],
                  ['openapi', openApiRouteName, groupOpenApiEndpoint, 'common.copyOpenApiUrl'],
                ] as const
              ).map(([type, name, endpoint, copyLabel]) => (
                <div
                  key={type}
                  className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-1.5"
                >
                  <span className="hub-mono min-w-0 wrap-anywhere text-xs text-[var(--hub-ink-3)]">
                    /{type}/<b className="font-medium text-[var(--hub-ink)]">{name}</b>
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
      </div>

      {/* Zone 3: Quiet Context Budget & Actions Footer */}
      <div
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2"
        style={{
          borderTop: '1px solid var(--hub-line-2)',
          fontSize: 12,
          color: 'var(--hub-ink-3)',
        }}
      >
        <div>
          {hasCostEstimate && cost ? (
            <>
              <button
                type="button"
                popoverTarget={costId}
                title={t('cost.totalFootprint')}
                className="flex items-center gap-1.5 py-1 hover:text-[var(--hub-ink)]"
              >
                <Info size={13} aria-hidden="true" />
                {footerSummary}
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
            footerSummary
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
              type="button"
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
