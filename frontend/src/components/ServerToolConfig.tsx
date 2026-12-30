import { CapabilitySelection } from './CapabilitySelection.js';
import GroupServerSkills from './GroupServerSkills';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  GroupFormData,
  IGroupServerConfig,
  Prompt,
  Resource,
  Server,
  ServerCost,
  Tool,
} from '@/types';
import { BookOpen, FileText, MessageSquare, Pin, Wrench } from 'lucide-react';
import { cn } from '@/utils/cn';
import { useRuntimeSettings } from '@/hooks/useSettingsData';
import { formatTokens } from '@/utils/contextCost';
import { getToolDescriptionInfo } from '@/utils/toolDescription';
import { Switch } from '@/components/ui/ToggleGroup';
import { selectsAll, toggleSelection } from '@/utils/capabilitySelection';
import {
  allowSkill,
  requiredForAllResources,
  servesSkill,
  serverSkillItems,
  unlistedResources,
  withSkillSelection,
} from '@/utils/groupServerSkills';

type CapabilityKey = 'tools' | 'prompts' | 'resources';
type ServerTab = CapabilityKey | 'skills';

const TABS = {
  tools: { labelKey: 'server.tools', Icon: Wrench },
  prompts: { labelKey: 'nav.prompts', Icon: MessageSquare },
  resources: { labelKey: 'nav.resources', Icon: FileText },
  skills: { labelKey: 'skills.title', Icon: BookOpen },
} as const;

const EMPTY_SELECTIONS: Pick<IGroupServerConfig, CapabilityKey> = {
  tools: [],
  prompts: [],
  resources: [],
};

const FULL_SELECTIONS: Pick<IGroupServerConfig, CapabilityKey> = {
  tools: 'all',
  prompts: 'all',
  resources: 'all',
};

interface ServerToolConfigProps {
  servers: Server[];
  value: string[] | IGroupServerConfig[];
  onChange: (value: IGroupServerConfig[]) => void;
  className?: string;
  serverCosts?: ServerCost[];
  skillsDelivery?: GroupFormData['skillsDelivery'];
}

interface CapabilityItem {
  annotations?: Record<string, unknown>;
  key: string;
  value: string;
  description?: string;
  defaultDescription?: string;
  hasDescriptionOverride?: boolean;
  unlisted?: boolean;
}

export const ServerToolConfig: React.FC<ServerToolConfigProps> = ({
  servers,
  value,
  onChange,
  className,
  serverCosts = [],
  skillsDelivery = 'native',
}) => {
  const { t } = useTranslation();
  const aliasInputId = React.useId();
  const tabsId = React.useId();
  const { nameSeparator, smartRoutingConfig } = useRuntimeSettings();
  const [expandedServers, setExpandedServers] = useState<Set<string>>(new Set());
  const [activeTabs, setActiveTabs] = useState<Record<string, ServerTab>>({});
  // The selections before editing and the Skills allowed since, so that an entry the
  // server does not list can still be selected again after deselecting it.
  const [knownSelections, setKnownSelections] = useState(
    () =>
      new Map<string, Pick<IGroupServerConfig, 'skills' | 'resources'>>(
        value.flatMap((item) => (typeof item === 'string' ? [] : [[item.name, item] as const])),
      ),
  );

  // Normalize current value to IGroupServerConfig[] format
  const normalizedValue: IGroupServerConfig[] = React.useMemo(() => {
    return value.map((item) => {
      if (typeof item === 'string') {
        return { name: item, ...FULL_SELECTIONS };
      }
      return {
        ...item,
        tools: item.tools || 'all',
        prompts: item.prompts || 'all',
        resources: item.resources || 'all',
      };
    });
  }, [value]);

  const visibleServers = React.useMemo(() => {
    const configuredNames = new Set(normalizedValue.map(({ name }) => name));
    return servers.filter((server) => server.enabled !== false || configuredNames.has(server.name));
  }, [servers, normalizedValue]);

  // Clean up expanded servers when servers are removed from configuration
  // But keep servers that were explicitly expanded even if they have no configuration
  React.useEffect(() => {
    const configuredServerNames = new Set(normalizedValue.map((config) => config.name));
    const visibleServerNames = new Set(visibleServers.map((server) => server.name));

    setExpandedServers((prev) => {
      const newSet = new Set<string>();
      prev.forEach((serverName) => {
        // Keep expanded if server is configured OR if server exists and user manually expanded it
        if (configuredServerNames.has(serverName) || visibleServerNames.has(serverName)) {
          newSet.add(serverName);
        }
      });
      return newSet;
    });
  }, [normalizedValue, visibleServers]);

  const toggleServer = (serverName: string) => {
    const existingIndex = normalizedValue.findIndex((config) => config.name === serverName);

    if (existingIndex >= 0) {
      // Remove server - this also removes all capability selections
      const newValue = normalizedValue.filter((config) => config.name !== serverName);
      onChange(newValue);
    } else {
      // Add server with all capabilities by default
      const newValue = [...normalizedValue, { name: serverName, ...FULL_SELECTIONS }];
      onChange(newValue);
    }
  };

  const toggleServerExpanded = (serverName: string) => {
    setExpandedServers((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(serverName)) {
        newSet.delete(serverName);
      } else {
        newSet.add(serverName);
      }
      return newSet;
    });
  };

  const hasAnyCapabilitySelection = (config: IGroupServerConfig) => {
    return (['tools', 'prompts', 'resources'] as CapabilityKey[]).some((capability) => {
      const selection = config[capability];
      return selection === 'all' || (Array.isArray(selection) && selection.length > 0);
    });
  };

  const updateServerCapability = (
    serverName: string,
    capability: CapabilityKey,
    selection: string[] | 'all',
    keepExpanded = false,
  ) => {
    const existingServer = normalizedValue.find((config) => config.name === serverName);
    const baseConfig: IGroupServerConfig = existingServer
      ? { ...existingServer }
      : { name: serverName, ...EMPTY_SELECTIONS };
    const nextConfig: IGroupServerConfig = {
      ...baseConfig,
      [capability]: selection,
    };
    // A deselected tool drops its pin, so selecting it again does not silently re-pin it
    if (capability === 'tools' && Array.isArray(selection) && nextConfig.pinnedTools) {
      nextConfig.pinnedTools = nextConfig.pinnedTools.filter((name) => selection.includes(name));
      if (nextConfig.pinnedTools.length === 0) delete nextConfig.pinnedTools;
    }

    if (!hasAnyCapabilitySelection(nextConfig)) {
      const newValue = normalizedValue.filter((config) => config.name !== serverName);
      onChange(newValue);
      if (!keepExpanded) {
        setExpandedServers((prev) => {
          const newSet = new Set(prev);
          newSet.delete(serverName);
          return newSet;
        });
      }
      return;
    }

    if (existingServer) {
      onChange(normalizedValue.map((config) => (config.name === serverName ? nextConfig : config)));
      return;
    }

    onChange([...normalizedValue, nextConfig]);
  };

  const updateServerAlias = (serverName: string, alias: string) => {
    const existingServer = normalizedValue.find((config) => config.name === serverName);
    if (!existingServer) return;

    const nextConfig: IGroupServerConfig = { ...existingServer };
    if (alias) {
      nextConfig.alias = alias;
    } else {
      delete nextConfig.alias;
    }

    onChange(normalizedValue.map((config) => (config.name === serverName ? nextConfig : config)));
  };

  const togglePinnedTool = (serverName: string, toolName: string) => {
    const existingServer = normalizedValue.find((config) => config.name === serverName);
    if (!existingServer) return;

    const pinnedTools = existingServer.pinnedTools ?? [];
    const nextConfig: IGroupServerConfig = {
      ...existingServer,
      pinnedTools: pinnedTools.includes(toolName)
        ? pinnedTools.filter((name) => name !== toolName)
        : [...pinnedTools, toolName],
    };
    if (nextConfig.pinnedTools!.length === 0) delete nextConfig.pinnedTools;

    onChange(normalizedValue.map((config) => (config.name === serverName ? nextConfig : config)));
  };

  const normalizeNamedCapability = (serverName: string, name: string) => {
    const prefix = `${serverName}${nameSeparator}`;
    return name.startsWith(prefix) ? name.slice(prefix.length) : name;
  };

  const getCapabilityItems = (server: Server, capability: CapabilityKey): CapabilityItem[] => {
    if (capability === 'tools') {
      return (server.tools || [])
        .filter((tool) => tool.enabled !== false)
        .map((tool: Tool) => ({
          key: tool.name,
          value: normalizeNamedCapability(server.name, tool.name),
          description: tool.description,
          annotations: tool.annotations,
          defaultDescription: tool.defaultDescription,
          hasDescriptionOverride: tool.hasDescriptionOverride,
        }));
    }

    if (capability === 'prompts') {
      return (server.prompts || [])
        .filter((prompt) => prompt.enabled !== false)
        .map((prompt: Prompt) => ({
          key: prompt.name,
          value: normalizeNamedCapability(server.name, prompt.name),
          description: prompt.description,
        }));
    }

    const config = normalizedValue.find(({ name }) => name === server.name);
    const unlisted = config
      ? // The known ones come first, so that an entry keeps its place when it is deselected.
        unlistedResources(server, knownSelections.get(server.name)?.resources, config.resources)
      : [];
    return [
      ...(server.resources || [])
        .filter((resource) => resource.enabled !== false)
        .map((resource: Resource) => ({
          key: resource.uri,
          value: resource.uri,
          description: resource.description,
        })),
      ...unlisted.map((uri) => ({ key: uri, value: uri, unlisted: true })),
    ];
  };

  // The values a selection must include before it counts as everything, null if none do.
  const getRequiredValues = (server: Server, capability: CapabilityKey) => {
    const values = getCapabilityItems(server, capability).map((item) => item.value);
    return capability === 'resources' ? requiredForAllResources(server, values) : values;
  };

  // Build one nested map (server -> item name -> cost) once per serverCosts change,
  // so per-render lookups don't rebuild a Map on every call (avoids O(N^2) churn).
  const serverCostsMap = React.useMemo(() => {
    const outerMap = new Map<string, Map<string, number>>();
    serverCosts.forEach((sc) => {
      const innerMap = new Map<string, number>();
      sc.items.forEach((i) => innerMap.set(i.name, i.cost));
      outerMap.set(sc.name, innerMap);
    });
    return outerMap;
  }, [serverCosts]);

  const costMapForServer = (serverName: string): Map<string, number> =>
    serverCostsMap.get(serverName) ?? new Map<string, number>();

  const getSelectedCapabilityCost = (server: Server, capability: CapabilityKey): number => {
    const costMap = costMapForServer(server.name);
    return getCapabilityItems(server, capability)
      .filter((item) => isCapabilityItemSelected(server.name, capability, item.value))
      .reduce((sum, item) => sum + (costMap.get(item.key) ?? 0), 0);
  };

  const getServerSelectedCost = (server: Server): number =>
    (['tools', 'prompts', 'resources'] as CapabilityKey[]).reduce(
      (sum, cap) => sum + getSelectedCapabilityCost(server, cap),
      0,
    );

  const toggleCapabilityItem = (
    serverName: string,
    capability: CapabilityKey,
    itemValue: string,
  ) => {
    const server = visibleServers.find((s) => s.name === serverName);
    if (!server) return;

    const allItems = getCapabilityItems(server, capability).map((item) => item.value);
    const serverConfig = normalizedValue.find((config) => config.name === serverName);

    if (!serverConfig) {
      updateServerCapability(serverName, capability, [itemValue]);
      return;
    }

    updateServerCapability(
      serverName,
      capability,
      toggleSelection(
        serverConfig[capability],
        allItems,
        itemValue,
        getRequiredValues(server, capability),
      ),
    );
  };

  const isServerSelected = (serverName: string) => {
    const serverConfig = normalizedValue.find((config) => config.name === serverName);
    return Boolean(serverConfig && hasAnyCapabilitySelection(serverConfig));
  };

  const isServerPartiallySelected = (serverName: string) => {
    const serverConfig = normalizedValue.find((config) => config.name === serverName);
    if (!serverConfig) return false;

    return (['tools', 'prompts', 'resources'] as CapabilityKey[]).some((capability) => {
      const selection = serverConfig[capability];
      return Array.isArray(selection) && selection.length > 0;
    });
  };

  const isCapabilityItemSelected = (
    serverName: string,
    capability: CapabilityKey,
    itemValue: string,
  ) => {
    const serverConfig = normalizedValue.find((config) => config.name === serverName);
    if (!serverConfig) return false;

    const selection = serverConfig[capability];
    if (selection === 'all') return true;
    return Array.isArray(selection) ? selection.includes(itemValue) : false;
  };

  const getSelectedCapabilityCount = (server: Server, capability: CapabilityKey) => {
    const serverConfig = normalizedValue.find((config) => config.name === server.name);
    if (!serverConfig) return 0;

    const items = getCapabilityItems(server, capability);
    const selection = serverConfig[capability];
    if (selection === 'all') return items.length;
    if (Array.isArray(selection)) {
      const itemSet = new Set(items.map((item) => item.value));
      return selection.filter((item) => itemSet.has(item)).length;
    }
    return 0;
  };

  const capabilityConfigs: Array<{
    key: CapabilityKey;
    titleKey: string;
    countKey: string;
    allKey: string;
  }> = [
    {
      key: 'tools',
      titleKey: 'groups.toolSelection',
      countKey: 'groups.toolsSelected',
      allKey: 'groups.allTools',
    },
    {
      key: 'prompts',
      titleKey: 'groups.promptSelection',
      countKey: 'groups.promptsSelected',
      allKey: 'groups.allPrompts',
    },
    {
      key: 'resources',
      titleKey: 'groups.resourceSelection',
      countKey: 'groups.resourcesSelected',
      allKey: 'groups.allResources',
    },
  ];

  const getSkillItems = (server: Server) => {
    const config = normalizedValue.find(({ name }) => name === server.name);
    return config
      ? serverSkillItems(server, config.skills, knownSelections.get(server.name)?.skills)
      : [];
  };

  const updateServerSkills = (serverName: string, selection: string[] | 'all') =>
    onChange(
      normalizedValue.map((config) =>
        config.name === serverName ? withSkillSelection(config, selection) : config,
      ),
    );

  const allowServerSkill = (serverName: string, uri: string) => {
    setKnownSelections((current) => {
      const known = current.get(serverName);
      const resources = Array.isArray(known?.resources) ? known.resources : [];
      return new Map(current).set(serverName, { ...known, resources: [...resources, uri] });
    });
    onChange(
      normalizedValue.map((config) =>
        config.name === serverName ? allowSkill(config, uri) : config,
      ),
    );
  };

  const getServerSummaryBadges = (server: Server) => {
    const config = normalizedValue.find(({ name }) => name === server.name);
    const upstreamSkills = server.upstreamSkills ?? [];
    const activeSkillCount = config
      ? upstreamSkills.filter(({ uri }) => servesSkill(config, uri)).length
      : 0;
    const selectedSkillCount = config
      ? upstreamSkills.filter(
          ({ uri }) => !Array.isArray(config.skills) || config.skills.includes(uri),
        ).length
      : 0;
    const upstreamSkillsServed = skillsDelivery === 'native' || skillsDelivery === 'both';

    const badges: Array<{
      key: ServerTab;
      count: number;
      tone?: 'ok' | 'warn' | 'muted';
      title?: string;
    }> = capabilityConfigs
      .map(({ key }) => ({
        key: key as ServerTab,
        count: getSelectedCapabilityCount(server, key),
      }))
      .filter((entry) => entry.count > 0);

    if (activeSkillCount > 0) {
      badges.push({
        key: 'skills',
        count: upstreamSkillsServed ? activeSkillCount : 0,
        tone: upstreamSkillsServed ? 'ok' : 'muted',
        title: upstreamSkillsServed ? undefined : t('groups.upstreamSkillsNotServed'),
      });
    } else if (selectedSkillCount > 0) {
      badges.push({
        key: 'skills',
        count: 0,
        tone: 'warn',
        title: t('groups.skillBlockedByResourcesHint'),
      });
    }

    return badges;
  };

  const handleTabKeyDown = (event: React.KeyboardEvent, tabs: ServerTab[], current: ServerTab) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (tabs.indexOf(current) + step + tabs.length) % tabs.length;
    const list = event.currentTarget;
    (list.children[next] as HTMLElement).click();
    (list.children[next] as HTMLElement).focus();
  };

  return (
    <div className={cn('space-y-4', className)}>
      <div className="space-y-3">
        {visibleServers.map((server, index) => {
          const isDisabled = server.enabled === false;
          const isOffline =
            !isDisabled && server.status !== 'connected' && server.status !== 'connecting';
          const isConnecting = !isDisabled && server.status === 'connecting';
          const isSelected = isDisabled || isServerSelected(server.name);
          const isPartiallySelected = !isDisabled && isServerPartiallySelected(server.name);
          const isExpanded = expandedServers.has(server.name);
          const serverConfig = normalizedValue.find((config) => config.name === server.name);
          const summaryBadges = isDisabled ? [] : getServerSummaryBadges(server);
          const serverCapabilities = capabilityConfigs.filter(
            ({ key }) => !isDisabled && getCapabilityItems(server, key).length > 0,
          );
          const skillItems = isDisabled ? [] : getSkillItems(server);
          const tabs: ServerTab[] = serverCapabilities.map(({ key }) => key);
          if (skillItems.length > 0) tabs.push('skills');
          const canExpand = !isDisabled && (tabs.length > 0 || Boolean(serverConfig));
          const activeTab = tabs.find((tab) => tab === activeTabs[server.name]) ?? tabs[0];
          const activeCapabilities = serverCapabilities.filter(({ key }) => key === activeTab);
          const panelId = `${tabsId}-${index}`;
          const panelProps = {
            role: 'tabpanel',
            id: panelId,
            'aria-labelledby': `${panelId}-${activeTab}`,
          };
          const costMap = costMapForServer(server.name);

          return (
            <div
              key={server.name}
              className="border border-[var(--hub-line)] rounded-lg bg-[var(--hub-surface)] hover:border-[var(--hub-ink-3)] hover:bg-[var(--hub-surface-hover)] transition-colors"
            >
              <div
                className={cn(
                  'flex items-center justify-between p-3 rounded-lg transition-colors',
                  canExpand && 'cursor-pointer',
                )}
                onClick={canExpand ? () => toggleServerExpanded(server.name) : undefined}
              >
                <label
                  className="flex cursor-pointer items-center space-x-3"
                  onClick={(e) => e.stopPropagation()}
                >
                  <input
                    type="checkbox"
                    ref={(el) => {
                      if (el) el.indeterminate = isPartiallySelected;
                    }}
                    checked={isSelected || isPartiallySelected}
                    onChange={() => toggleServer(server.name)}
                    className="w-4 h-4 text-blue-600 accent-[var(--hub-accent)] rounded focus:ring-blue-500"
                  />
                  <span className="font-medium text-[var(--hub-ink)] cursor-pointer select-none">
                    {server.name}
                  </span>
                </label>

                <div className="flex flex-wrap items-center justify-end gap-x-3">
                  {isDisabled && (
                    <span className="hub-status muted">{t('server.disabled')}</span>
                  )}
                  {isConnecting && (
                    <span className="hub-status muted">{t('status.connecting')}</span>
                  )}
                  {isOffline && (
                    <span className="hub-status err">{t('status.offline')}</span>
                  )}
                  {!isDisabled && getServerSelectedCost(server) > 0 && (
                    <span className="text-sm text-[var(--hub-ink-3)] hub-mono" title={t('cost.estimate')}>
                      Σ {formatTokens(getServerSelectedCost(server))}
                    </span>
                  )}
                  {summaryBadges.map(({ key, count, tone = 'ok', title }) => {
                    const { Icon, labelKey } = TABS[key];
                    const toneClass =
                      tone === 'warn'
                        ? 'text-amber-600 dark:text-amber-400'
                        : tone === 'muted'
                          ? 'text-[var(--hub-ink-3)]'
                          : 'text-green-600 dark:text-green-400';
                    return (
                      <span
                        key={key}
                        title={title ?? t(labelKey)}
                        className={`text-sm ${toneClass} flex items-center gap-1`}
                      >
                        <Icon size={14} /> {count}
                      </span>
                    );
                  })}

                  {canExpand && (
                    <button
                      type="button"
                      className="p-1 text-[var(--hub-ink-3)] hover:text-[var(--hub-ink-2)] transition-colors"
                    >
                      <svg
                        className={cn('w-5 h-5 transition-transform', isExpanded && 'rotate-180')}
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M19 9l-7 7-7-7"
                        />
                      </svg>
                    </button>
                  )}
                </div>
              </div>

              {isExpanded && canExpand && (
                <div className="border-t border-[var(--hub-line)] bg-[var(--hub-bg-2)] p-3">
                  <div className="space-y-3">
                    {serverConfig && (
                      <div className="space-y-1.5" onClick={(e) => e.stopPropagation()}>
                        <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3 items-end">
                          <div>
                            <label
                              htmlFor={`${aliasInputId}-${server.name}`}
                              className="block text-xs font-medium text-[var(--hub-ink-2)] mb-1"
                            >
                              {t('groups.alias')}
                            </label>
                            <input
                              type="text"
                              id={`${aliasInputId}-${server.name}`}
                              value={serverConfig.alias || ''}
                              placeholder={server.name}
                              onChange={(event) => updateServerAlias(server.name, event.target.value)}
                              className="hub-input w-full"
                            />
                          </div>
                          <div className="flex items-center gap-2 text-xs text-[var(--hub-ink-2)] pb-1.5">
                            <Switch
                              id={`preserve-tool-names-${server.name}`}
                              size="compact"
                              checked={serverConfig.preserveToolNames === true}
                              onCheckedChange={(checked) =>
                                onChange(
                                  normalizedValue.map((config) =>
                                    config.name === server.name
                                      ? { ...config, preserveToolNames: checked }
                                      : config,
                                  ),
                                )
                              }
                            />
                            <label
                              htmlFor={`preserve-tool-names-${server.name}`}
                              className="cursor-pointer whitespace-nowrap"
                            >
                              {t('groups.preserveToolNames')}
                            </label>
                          </div>
                        </div>
                        <p className="text-xs text-[var(--hub-ink-3)]">
                          {t('groups.preserveToolNamesHint')}
                        </p>
                      </div>
                    )}
                    {tabs.length > 0 && (
                    <div
                      role="tablist"
                      aria-label={server.name}
                      onKeyDown={(event) => handleTabKeyDown(event, tabs, activeTab)}
                      className="flex flex-wrap gap-x-1 border-b border-[var(--hub-line)]"
                    >
                      {tabs.map((tab) => (
                        <button
                          key={tab}
                          type="button"
                          role="tab"
                          id={`${panelId}-${tab}`}
                          aria-selected={tab === activeTab}
                          aria-controls={panelId}
                          tabIndex={tab === activeTab ? 0 : -1}
                          onClick={() =>
                            setActiveTabs((current) => ({ ...current, [server.name]: tab }))
                          }
                          className={cn(
                            'border-b-2 px-3 py-1.5 text-sm transition-colors',
                            tab === activeTab
                              ? 'border-[var(--hub-accent)] font-medium text-[var(--hub-ink)]'
                              : 'border-transparent text-[var(--hub-ink-3)] hover:text-[var(--hub-ink-2)]',
                          )}
                        >
                          {t(TABS[tab].labelKey)} (
                          {tab === 'skills'
                            ? skillItems.length
                            : getCapabilityItems(server, tab).length}
                          )
                        </button>
                      ))}
                    </div>
                    )}
                    {activeTab === 'skills' && serverConfig && (
                      <div {...panelProps}>
                        <GroupServerSkills
                          config={serverConfig}
                          servers={servers}
                          configs={normalizedValue}
                          items={skillItems}
                          served={skillsDelivery === 'native' || skillsDelivery === 'both'}
                          onChange={(selection) => updateServerSkills(server.name, selection)}
                          onAllow={(uri) => allowServerSkill(server.name, uri)}
                        />
                      </div>
                    )}
                    {activeCapabilities.map(({ key, titleKey, countKey, allKey }) => {
                      const items = getCapabilityItems(server, key);
                      const selectedCount = getSelectedCapabilityCount(server, key);
                      const allSelected = selectsAll(
                        serverConfig?.[key],
                        getRequiredValues(server, key),
                      );

                      return (
                        <div key={key} {...panelProps}>
                          <div className="flex items-center justify-between mb-3">
                            <span className="text-sm font-medium text-[var(--hub-ink-2)]">{t(titleKey)}</span>
                            <div className="flex items-center gap-3">
                              {serverConfig && (
                                <span className="text-xs text-green-600 dark:text-green-400">
                                  {allSelected
                                    ? `(${t(allKey)} ${items.length}/${items.length})`
                                    : `(${t(countKey)} ${selectedCount}/${items.length})`}
                                </span>
                              )}
                              {serverConfig && getSelectedCapabilityCost(server, key) > 0 && (
                                <span
                                  className="text-xs text-[var(--hub-ink-3)] hub-mono"
                                  title={t('cost.estimate')}
                                >
                                  Σ {formatTokens(getSelectedCapabilityCost(server, key))}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  updateServerCapability(
                                    server.name,
                                    key,
                                    allSelected ? [] : 'all',
                                    true,
                                  );
                                }}
                                className="text-sm text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 transition-colors"
                              >
                                {allSelected ? t('groups.selectNone') : t('groups.selectAll')}
                              </button>
                            </div>
                          </div>

                          <CapabilitySelection
                            items={items}
                            selection={serverConfig?.[key] ?? []}
                            tools={key === 'tools'}
                            label={t(titleKey)}
                            onChange={(selection) =>
                              updateServerCapability(server.name, key, selection, true)
                            }
                          >
                            {(item) => {
                              const isChecked = isCapabilityItemSelected(
                                server.name,
                                key,
                                item.value,
                              );
                              const isPinned = Boolean(
                                serverConfig?.pinnedTools?.includes(item.value),
                              );
                              const descriptionInfo =
                                key === 'tools'
                                  ? getToolDescriptionInfo(
                                      {
                                        description: item.description,
                                        defaultDescription: item.defaultDescription,
                                        hasDescriptionOverride: item.hasDescriptionOverride,
                                      },
                                      t('tool.noDescription'),
                                    )
                                  : null;
                              const descriptionTitle = descriptionInfo?.hasDescriptionOverride
                                ? t('tool.defaultDescriptionTooltip', {
                                    description: descriptionInfo.defaultDescription,
                                  })
                                : item.description;

                              return (
                                <div key={item.key} className="flex min-w-0 items-center gap-2">
                                  <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                                    <input
                                      type="checkbox"
                                      checked={isChecked}
                                      onChange={() =>
                                        toggleCapabilityItem(server.name, key, item.value)
                                      }
                                      className="w-3 h-3 text-blue-600 accent-[var(--hub-accent)] rounded focus:ring-blue-500"
                                    />
                                    <span
                                      className={cn(
                                        'text-[var(--hub-ink-2)] break-all',
                                        !item.unlisted && 'whitespace-nowrap flex-shrink-0',
                                      )}
                                    >
                                      {item.value}
                                    </span>
                                    {item.unlisted && (
                                      <span
                                        className="hub-status muted ml-auto flex-shrink-0"
                                        title={t('groups.resourceNotListedHint')}
                                      >
                                        {t('groups.resourceNotListed')}
                                      </span>
                                    )}
                                    {(item.description ||
                                      descriptionInfo?.hasDescriptionOverride) && (
                                      <span className="min-w-0 flex items-center gap-1 text-[var(--hub-ink-3)] text-xs truncate">
                                        <span
                                          className="truncate"
                                          title={descriptionTitle || undefined}
                                        >
                                          {descriptionInfo
                                            ? descriptionInfo.currentDescription
                                            : item.description}
                                        </span>
                                        {descriptionInfo?.hasDescriptionOverride && (
                                          <span
                                            className="inline-flex flex-shrink-0 items-center rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:border-amber-700/60 dark:bg-amber-900/20 dark:text-amber-300"
                                            title={descriptionTitle || undefined}
                                          >
                                            {t('tool.descriptionModifiedBadge')}
                                          </span>
                                        )}
                                      </span>
                                    )}
                                    {costMap.get(item.key) != null && (
                                      <span
                                        className="text-xs text-[var(--hub-ink-3)] hub-mono whitespace-nowrap ml-auto flex-shrink-0"
                                        title={t('cost.estimate')}
                                      >
                                        Σ {formatTokens(costMap.get(item.key)!)}
                                      </span>
                                    )}
                                  </label>
                                  {/* Shown while Smart Routing is on, and for an existing pin even
                                      when it is off, so a pin is never left invisible */}
                                  {key === 'tools' &&
                                    isChecked &&
                                    (smartRoutingConfig.enabled || isPinned) && (
                                      <button
                                        type="button"
                                        onClick={() => togglePinnedTool(server.name, item.value)}
                                        title={t(isPinned ? 'groups.unpinTool' : 'groups.pinTool')}
                                        aria-label={t('groups.pinToolLabel')}
                                        aria-pressed={isPinned}
                                        className={cn(
                                          'flex-shrink-0 transition-colors',
                                          isPinned
                                            ? 'text-blue-600'
                                            : 'text-[var(--hub-ink-3)] hover:text-[var(--hub-ink-2)]',
                                        )}
                                      >
                                        <Pin size={12} fill={isPinned ? 'currentColor' : 'none'} />
                                      </button>
                                    )}
                                </div>
                              );
                            }}
                          </CapabilitySelection>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {visibleServers.length === 0 && (
        <p className="text-[var(--hub-ink-3)] text-sm">{t('groups.noServerOptions')}</p>
      )}
    </div>
  );
};
