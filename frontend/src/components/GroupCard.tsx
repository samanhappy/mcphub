import { useAuth } from '@/contexts/AuthContext';
import { useState, useRef, useEffect, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Store,
  Edit3,
  Trash2,
  Copy,
  Check,
  Link as LinkIcon,
  FileCode,
  ChevronDown,
  BookOpen,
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
import { useRuntimeSettings } from '@/hooks/useSettingsData';
import type { BuiltinPublicationItem } from '@/hooks/useBuiltinCatalog';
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

function GroupRouteLines({
  diagram,
  serverOrder,
  mcpSourceCounts,
}: {
  diagram: RefObject<HTMLDivElement | null>;
  serverOrder: string;
  mcpSourceCounts: string;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [paths, setPaths] = useState({ servers: '', mcp: '' });

  useEffect(() => {
    const root = diagram.current;
    const canvas = svg.current;
    const mcp = root?.querySelector('[data-route-endpoint="mcp"]');
    const openApi = root?.querySelector('[data-route-endpoint="openapi"]');
    if (!root || !canvas || !mcp || !openApi) return;
    const servers = [...root.querySelectorAll('[data-route-source="server"]')];
    const mcpNodes = [...root.querySelectorAll('[data-route-source="mcp"]')];

    const draw = () => {
      const { top, width } = canvas.getBoundingClientRect();
      if (width === 0) return;
      const center = (node: Element) => {
        const rect = node.getBoundingClientRect();
        return rect.top - top + rect.height / 2;
      };
      const mcpY = center(mcp);
      const openApiY = center(openApi);
      const junctionX = width * 0.55;
      const serverYs = servers.map(center);
      const routeYs = [...serverYs, mcpY, openApiY];
      const mergeX = width - 8;
      const next = {
        servers: servers.length
          ? [
              ...serverYs.map((y) => `M 0,${y} H ${junctionX}`),
              `M ${junctionX},${Math.min(...routeYs)} V ${Math.max(...routeYs)}`,
              `M ${junctionX},${mcpY} H ${width}`,
              `M ${junctionX},${openApiY} H ${width}`,
            ].join(' ')
          : '',
        mcp: mcpNodes
          .map((node) => {
            const y = center(node);
            return `M 0,${y} H ${junctionX} C ${mergeX},${y} ${junctionX},${mcpY} ${mergeX},${mcpY} H ${width}`;
          })
          .join(' '),
      };
      setPaths((current) =>
        current.servers === next.servers && current.mcp === next.mcp ? current : next,
      );
    };

    draw();
    const observer = new ResizeObserver(draw);
    [root, canvas, mcp, openApi, ...servers, ...mcpNodes].forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [diagram, serverOrder, mcpSourceCounts]);

  return (
    <div className="group-route-lines relative self-stretch" aria-hidden="true">
      <svg
        ref={svg}
        className="absolute inset-0 size-full overflow-visible"
        fill="none"
        stroke="var(--hub-ink-3)"
        strokeOpacity="0.65"
        strokeDasharray="3 3"
        strokeLinecap="round"
      >
        <path d={paths.servers} />
        <path d={paths.mcp} />
      </svg>
    </div>
  );
}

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
  const linksToMcp = !!availableSkills;
  const countGroupBuiltins = (items?: BuiltinPublicationItem[]) =>
    items?.filter(
      (item) =>
        item.enabled !== false && Array.isArray(item.groupIds) && item.groupIds.includes(group.id),
    ).length;
  const builtinNodes = [
    { kind: 'prompts', count: countGroupBuiltins(prompts), Icon: MessageSquare },
    { kind: 'resources', count: countGroupBuiltins(resources), Icon: FileText },
  ] as const;
  const mcpSourceCounts = JSON.stringify([
    availableSkills,
    ...builtinNodes.map(({ count }) => count),
  ]);
  const skillNodeStatus =
    skillsDelivery === 'off'
      ? 'groups.skillsDeliveryOff'
      : skills?.length && !linksToMcp
        ? 'groups.allSkillsPaused'
        : undefined;
  const { showToast } = useToast();
  const { installConfig, nameSeparator, routingConfig } = useRuntimeSettings();
  const baseUrl = installConfig?.baseUrl?.replace(/\/+$/, '') || '';

  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [clientConfigTarget, setClientConfigTarget] = useState<ClientSnippetTarget | null>(null);
  const [copied, setCopied] = useState(false);
  const [showCopyDropdown, setShowCopyDropdown] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const diagramRef = useRef<HTMLDivElement>(null);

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

  const serverNames = getServerNames(group.servers);
  const groupServers = servers.filter((s) => serverNames.includes(s.name));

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
        ) : skills?.length ? (
          t('groups.skillsAvailableCount', { available: availableSkills, linked: skills.length })
        ) : (
          availableSkills
        )}
      </span>
      {linksToMcp && <span className="sr-only"> · MCP</span>}
    </>
  );

  return (
    <div className="hub-card flex h-full flex-col overflow-visible">
      {/* Header */}
      <div
        className="flex items-start gap-3 px-4 py-3"
        style={{ borderBottom: '1px solid var(--hub-line-2)' }}
      >
        <div className="flex-1 min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span
              className="wrap-anywhere"
              style={{ fontSize: 15, fontWeight: 600, letterSpacing: '-0.015em' }}
            >
              {group.name}
            </span>
            <span
              className="hub-mono max-w-full"
              style={{
                fontSize: 11,
                color: 'var(--hub-ink-3)',
                padding: '0 6px',
                border: '1px solid var(--hub-line)',
                borderRadius: 4,
                height: 18,
                display: 'inline-flex',
                alignItems: 'center',
              }}
              title={group.id}
            >
              <span className="truncate">{group.id}</span>
            </span>
          </div>
          <div className="mt-1 text-xs text-[var(--hub-ink-3)]">
            {group.visibility
              ? t(
                  `server.visibility${group.visibility === 'group' ? 'Group' : group.visibility === 'public' ? 'Public' : 'Private'}`,
                )
              : t('groups.legacyVisibility')}
          </div>
          {group.description && (
            <div style={{ fontSize: 12.5, color: 'var(--hub-ink-3)', marginTop: 2 }}>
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
            <>
              <button
                onClick={(event) => {
                  event.currentTarget.focus();
                  onEdit(group, 'general');
                }}
                className="hub-icon-btn sm"
                title={t('groups.edit')}
              >
                <Edit3 size={13} />
              </button>
              <button
                onClick={() => setShowDeleteDialog(true)}
                className="hub-icon-btn sm"
                title={t('groups.delete')}
                style={{ color: 'var(--hub-ink-3)' }}
              >
                <Trash2 size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="group-route flex flex-1">
        <div ref={diagramRef} className="group-route-diagram grid flex-1 items-center px-4 py-3">
          <div className="flex min-w-0 flex-col gap-1.5">
            {groupServers.map((s) => {
              const tn = tally(s);
              return (
                <div key={s.name} data-route-source="server" className="group-route-node">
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
            <div data-route-source={linksToMcp ? 'mcp' : undefined} className="group-route-node">
              {skillNode}
            </div>
            {builtinNodes.map(
              ({ kind, count, Icon }) =>
                count !== undefined && (
                  <div
                    key={kind}
                    data-route-source={count > 0 ? 'mcp' : undefined}
                    className="group-route-node"
                  >
                    <span className="group-route-marker text-[var(--hub-ink-3)]">
                      <Icon size={12} aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1 wrap-anywhere">{t(`pages.${kind}.title`)}</span>
                    <span className="group-route-value hub-mono">{count}</span>
                    {count > 0 && <span className="sr-only"> · MCP</span>}
                  </div>
                ),
            )}
          </div>

          <GroupRouteLines
            diagram={diagramRef}
            serverOrder={JSON.stringify(groupServers.map(({ name }) => name))}
            mcpSourceCounts={mcpSourceCounts}
          />

          <div className="min-w-0 divide-y divide-[var(--hub-line)] overflow-hidden rounded-md border border-[var(--hub-line)] bg-[var(--hub-bg-2)]">
            {(
              [
                ['mcp', group.name, groupEndpoint, 'common.copyUrl'],
                ['openapi', openApiRouteName, groupOpenApiEndpoint, 'common.copyOpenApiUrl'],
              ] as const
            ).map(([type, name, endpoint, copyLabel]) => (
              <div
                key={type}
                data-route-endpoint={type}
                className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-2"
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

      {/* Footer */}
      <div
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2"
        style={{
          borderTop: '1px solid var(--hub-line-2)',
          background: 'var(--hub-bg-2)',
          fontSize: 12,
          color: 'var(--hub-ink-3)',
        }}
      >
        <div>
          <div className="hub-mono">
            <span className="inline-block whitespace-nowrap">
              <span style={{ color: 'var(--hub-ink-2)' }}>{groupServers.length}</span>{' '}
              {t('common.countServer', { count: groupServers.length })}
            </span>
            <span className="inline-block whitespace-nowrap">
              {' · '}
              <span style={{ color: 'var(--hub-ink-2)' }}>{totalVisibleTools}</span>{' '}
              {t('common.countTool', { count: totalVisibleTools })}
            </span>
            {availableSkills !== undefined && (
              <span className="inline-block whitespace-nowrap">
                {' · '}
                <span style={{ color: 'var(--hub-ink-2)' }}>{availableSkills}</span>{' '}
                {t('groups.skillsCountLabel', { count: availableSkills })}
              </span>
            )}
            {builtinNodes.map(({ kind, count }) =>
              count !== undefined ? (
                <span key={kind} className="inline-block whitespace-nowrap">
                  {' · '}
                  <span style={{ color: 'var(--hub-ink-2)' }}>{count}</span>{' '}
                  {t(`groups.${kind}CountLabel`, { count })}
                </span>
              ) : null,
            )}
          </div>
          {cost && (
            <div className="hub-mono mt-1" style={{ fontSize: 11.5, color: 'var(--hub-ink-3)' }}>
              <div title={t('cost.estimate')}>
                {t('cost.totalFootprint')}: {formatTokens(cost.direct.exposed)}/
                {formatTokens(cost.direct.gross)}
              </div>
              {cost.smartRouting && (
                <>
                  <div>
                    {t('cost.smartRouting')}: {formatTokens(cost.smartRouting.base)} (
                    {t('cost.saved', {
                      percent: percentSaved(cost.direct.exposed, cost.smartRouting.base),
                    })}
                    )
                  </div>
                  <div title={t('cost.smartRoutingPdHint')}>
                    {t('cost.smartRoutingPd')}:{' '}
                    {formatTokens(cost.smartRouting.progressiveDisclosure)}
                  </div>
                </>
              )}
              {cost.connectedCount < cost.totalCount && (
                <div>
                  {t('cost.connectedOf', {
                    connected: cost.connectedCount,
                    total: cost.totalCount,
                  })}
                </div>
              )}
            </div>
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
                    baseUrl,
                    groupId: group.id,
                    header: routingConfig.bearerAuthHeaderName,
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
              {t('groups.configure')}
              <ChevronDown size={11} style={{ transform: 'rotate(-90deg)' }} />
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
