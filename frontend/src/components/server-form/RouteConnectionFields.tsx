import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import type { ServerFormData } from '../../types';
import { useServerData } from '../../hooks/useServerData';
import { Select } from '../ui/Select';
import { Switch } from '../ui/ToggleGroup';
import { FieldLabel } from './FormPrimitives';

interface RouteConnectionFieldsProps {
  formData: ServerFormData;
  setFormData: React.Dispatch<React.SetStateAction<ServerFormData>>;
  currentServerName?: string;
  onFieldMutated: () => void;
}

export const RouteConnectionFields: React.FC<RouteConnectionFieldsProps> = ({
  formData,
  setFormData,
  currentServerName,
  onFieldMutated,
}) => {
  const { t } = useTranslation();
  const { allServers } = useServerData();

  const routeState = formData.route ?? {
    primary: '',
    requireIdentical: true,
    defaultRoute: '',
    members: [{ synonym: '', serverName: '' }],
  };

  const memberServerOptions = useMemo(() => {
    const candidates = allServers
      .filter(
        (srv) =>
          srv.config?.type !== 'route' &&
          (!currentServerName || srv.name !== currentServerName),
      )
      .map((srv) => srv.name);
    // Preserve any configured server names that may not currently be in the list
    for (const entry of routeState.members) {
      if (entry.serverName && !candidates.includes(entry.serverName)) {
        candidates.push(entry.serverName);
      }
    }
    return candidates
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ value: name, label: name }));
  }, [allServers, currentServerName, routeState.members]);

  const configuredMemberServers = useMemo(() => {
    const names = Array.from(
      new Set(
        routeState.members
          .map((entry) => entry.serverName.trim())
          .filter((name) => name.length > 0),
      ),
    );
    return names.map((name) => ({ value: name, label: name }));
  }, [routeState.members]);

  const configuredSynonyms = useMemo(() => {
    const keys = Array.from(
      new Set(
        routeState.members
          .map((entry) => entry.synonym.trim())
          .filter((key) => key.length > 0),
      ),
    );
    return [
      { value: '', label: t('server.route.noDefaultRoute', 'None (require X-MCP-Route header)') },
      ...keys.map((key) => ({ value: key, label: key })),
    ];
  }, [routeState.members, t]);

  const patchRoute = (patch: Partial<NonNullable<ServerFormData['route']>>) => {
    onFieldMutated();
    setFormData((prev) => ({
      ...prev,
      route: {
        primary: prev.route?.primary ?? '',
        requireIdentical: prev.route?.requireIdentical ?? true,
        defaultRoute: prev.route?.defaultRoute ?? '',
        members: prev.route?.members ?? [{ synonym: '', serverName: '' }],
        ...patch,
      },
    }));
  };

  const handleMemberChange = (index: number, field: 'synonym' | 'serverName', value: string) => {
    const nextMembers = routeState.members.map((entry, idx) =>
      idx === index ? { ...entry, [field]: value } : entry,
    );
    // Auto-select first chosen server as primary if primary is not yet set
    const nextPrimary =
      !routeState.primary && field === 'serverName' && value ? value : routeState.primary;
    patchRoute({ members: nextMembers, primary: nextPrimary });
  };

  const handleAddMember = () => {
    patchRoute({
      members: [...routeState.members, { synonym: '', serverName: '' }],
    });
  };

  const handleRemoveMember = (index: number) => {
    const nextMembers = routeState.members.filter((_, idx) => idx !== index);
    const remainingServers = new Set(nextMembers.map((entry) => entry.serverName.trim()));
    const remainingSynonyms = new Set(nextMembers.map((entry) => entry.synonym.trim()));
    patchRoute({
      members: nextMembers.length > 0 ? nextMembers : [{ synonym: '', serverName: '' }],
      primary: remainingServers.has(routeState.primary)
        ? routeState.primary
        : (nextMembers.find((entry) => entry.serverName.trim())?.serverName.trim() ?? ''),
      defaultRoute: remainingSynonyms.has(routeState.defaultRoute) ? routeState.defaultRoute : '',
    });
  };

  return (
    <div className="space-y-4">
      <p className="text-xs text-[var(--hub-ink-3)]">
        {t(
          'server.route.description',
          'Expose one clean tool surface from the primary server and route tools/call requests to a member via the X-MCP-Route HTTP header.',
        )}
      </p>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <FieldLabel required>{t('server.route.members', 'Route Members')}</FieldLabel>
          <button
            type="button"
            onClick={handleAddMember}
            className="hub-btn sm inline-flex items-center gap-1"
          >
            <Plus size={12} />
            <span>{t('server.route.addMember', 'Add member')}</span>
          </button>
        </div>

        <div className="space-y-2">
          {routeState.members.map((member, index) => (
            <div
              key={index}
              className="grid grid-cols-1 sm:grid-cols-[1fr_1.2fr_auto] gap-2 items-center"
            >
              <input
                id={`route-member-synonym-${index}`}
                type="text"
                autoComplete="off"
                value={member.synonym}
                onChange={(e) => handleMemberChange(index, 'synonym', e.target.value)}
                placeholder={t('server.route.synonymPlaceholder', 'X-MCP-Route value (e.g. ut)')}
                aria-label={t('server.route.synonym', 'Route key')}
                className="hub-input w-full hub-mono"
              />
              <Select
                id={`route-member-server-${index}`}
                value={member.serverName}
                onChange={(value) => handleMemberChange(index, 'serverName', value)}
                size="md"
                className="w-full"
                mutedWhenEmpty
                aria-label={t('server.route.targetServer', 'Target server')}
                options={[
                  {
                    value: '',
                    label: t('server.route.selectServer', 'Select server...'),
                  },
                  ...memberServerOptions,
                ]}
              />
              <button
                type="button"
                onClick={() => handleRemoveMember(index)}
                className="hub-icon-btn sm text-[var(--hub-ink-3)] hover:text-red-500"
                aria-label={t('server.route.removeMember', 'Remove member')}
                title={t('server.route.removeMember', 'Remove member')}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <FieldLabel htmlFor="route-primary" required>
            {t('server.route.primary', 'Primary Reference Server')}
          </FieldLabel>
          <Select
            id="route-primary"
            value={routeState.primary}
            onChange={(value) => patchRoute({ primary: value })}
            size="md"
            className="w-full"
            mutedWhenEmpty
            aria-label={t('server.route.primary', 'Primary Reference Server')}
            options={[
              {
                value: '',
                label: t('server.route.selectPrimary', 'Select primary server...'),
              },
              ...configuredMemberServers,
            ]}
          />
          <p className="text-[11.5px] text-[var(--hub-ink-3)] mt-1">
            {t(
              'server.route.primaryHint',
              'Provides the reference tools/list and serverInfo. If unavailable, the route fails closed.',
            )}
          </p>
        </div>

        <div>
          <FieldLabel htmlFor="route-default">
            {t('server.route.defaultRoute', 'Default Route (Optional)')}
          </FieldLabel>
          <Select
            id="route-default"
            value={routeState.defaultRoute}
            onChange={(value) => patchRoute({ defaultRoute: value })}
            size="md"
            className="w-full"
            mutedWhenEmpty
            aria-label={t('server.route.defaultRoute', 'Default Route (Optional)')}
            options={configuredSynonyms}
          />
          <p className="text-[11.5px] text-[var(--hub-ink-3)] mt-1">
            {t(
              'server.route.defaultRouteHint',
              'Used when a request omits X-MCP-Route. Leave empty to require the header.',
            )}
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--hub-line-2)]">
        <div className="min-w-0">
          <label
            htmlFor="route-require-identical"
            className="text-xs font-medium text-[var(--hub-ink)] block"
          >
            {t('server.route.requireIdentical', 'Require identical tools and server version')}
          </label>
          <p id="route-require-identical-desc" className="text-[11.5px] text-[var(--hub-ink-3)]">
            {t(
              'server.route.requireIdenticalHint',
              'Members whose serverInfo or normalized tools/list differ from primary are marked error and blocked from routing.',
            )}
          </p>
        </div>
        <Switch
          id="route-require-identical"
          checked={routeState.requireIdentical}
          onCheckedChange={(checked) => patchRoute({ requireIdentical: checked })}
          size="compact"
          aria-describedby="route-require-identical-desc"
        />
      </div>
    </div>
  );
};
