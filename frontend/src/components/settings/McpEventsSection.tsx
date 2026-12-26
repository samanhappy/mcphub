import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  McpEventsSettings,
  McpEventSubscriptionSummary,
} from '../../../../src/types/mcpEvents.js';
import type { Server } from '@/types';
import { useToast } from '@/contexts/ToastContext';
import { apiDelete, apiGet, apiPut } from '@/utils/fetchInterceptor';
import { Switch } from '@/components/ui/ToggleGroup';
import { Select } from '@/components/ui/Select';
import {
  SettingsCard,
  SettingsRow,
  SettingsSaveBar,
  SettingsToggleRow,
} from './SettingsPrimitives';

interface EventsManagement {
  settings?: McpEventsSettings;
  available: boolean;
  cancellationFailures?: number;
  subscriptions: McpEventSubscriptionSummary[];
}

interface Props {
  servers: Server[];
  highlighted: boolean;
  onDirtyChange: (section: string, dirty: boolean) => void;
}

function isHttpsOrigin(origin: string) {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin;
  } catch {
    return false;
  }
}

function callbackRows(settings?: McpEventsSettings) {
  if (!settings) return [];
  return settings.callbackOrigins.map((origin) => ({
    origin,
    chatgpt: settings.chatgptCallbackOrigins.includes(origin),
  }));
}

const section = 'mcp-events';
const endpoint = '/mcp-events';

function EventControls({
  id,
  name,
  draft,
  onChange,
}: {
  id: string;
  name: string;
  draft: McpEventsSettings;
  onChange: (settings: McpEventsSettings) => void;
}) {
  const { t } = useTranslation();
  const [names, setNames] = useState<string[] | null>();
  const disabled = draft.disabledEvents ?? [];
  const load = async () => {
    setNames(undefined);
    const query = new URLSearchParams({ server: name, serverId: id });
    const response = await apiGet<{ success: boolean; data?: { names: string[] } }>(
      endpoint + '?' + query,
    );
    setNames(response.data?.names ?? null);
  };
  const events = new Set([
    ...(names ?? []),
    ...disabled.filter((e) => e.serverId === id).map((e) => e.name),
  ]);
  return (
    <details
      className="text-sm lg:col-span-3"
      onToggle={(e) => {
        if (e.currentTarget.open) void load();
      }}
    >
      <summary className="cursor-pointer text-[var(--hub-ink-2)]">
        {t('settings.mcpEvents.events')}
      </summary>
      {names === undefined ? (
        <p>{t('common.loading')}</p>
      ) : names === null ? (
        <p role="alert">{t('settings.mcpEvents.loadFailed')}</p>
      ) : (
        !events.size && <p>{t('settings.mcpEvents.empty')}</p>
      )}
      {Array.from(events, (event) => {
        const matches = (item: (typeof disabled)[number]) =>
          item.serverId === id && item.name === event;
        return (
          <div key={event} className="flex items-center justify-between gap-3 py-1.5 pl-4">
            <span className="break-all">{event}</span>
            <Switch
              size="compact"
              aria-label={name + ' · ' + event}
              checked={!disabled.some(matches)}
              onCheckedChange={(enabled) =>
                onChange({
                  ...draft,
                  disabledEvents: enabled
                    ? disabled.filter((item) => !matches(item))
                    : [...disabled, { serverId: id, name: event }],
                })
              }
            />
          </div>
        );
      })}
    </details>
  );
}

export default function McpEventsSection({ servers, highlighted, onDirtyChange }: Props) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [data, setData] = useState<EventsManagement>();
  const [draft, setDraft] = useState<McpEventsSettings>();
  const [query, setQuery] = useState('');
  const [configuredOnly, setConfiguredOnly] = useState(false);
  const [rows, setRows] = useState(() => callbackRows());
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const savedRows = callbackRows(data?.settings);
  const callbacksChanged =
    rows.length !== savedRows.length ||
    rows.some(
      ({ origin, chatgpt }, i) =>
        origin !== savedRows[i].origin || chatgpt !== savedRows[i].chatgpt,
    );
  const dirty = draft !== data?.settings || callbacksChanged;
  const origins = rows.map((row) => row.origin.trim());
  const duplicate = new Set(origins).size !== origins.length;
  const invalid = origins.map((origin) => callbacksChanged && !isHttpsOrigin(origin));
  const updateRow = (index: number, changes: Partial<(typeof rows)[number]>) =>
    setRows(rows.map((row, i) => (i === index ? { ...row, ...changes } : row)));

  const load = useCallback(async () => {
    const response = await apiGet<{ success: boolean; data?: EventsManagement }>(endpoint);
    setLoadFailed(!response.success || !response.data);
    if (!response.success || !response.data) return;
    setData(response.data);
    setDraft(response.data.settings);
    setRows(callbackRows(response.data.settings));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    onDirtyChange(section, dirty);
    return () => onDirtyChange(section, false);
  }, [dirty, onDirtyChange]);

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const response = await apiPut<{ success: boolean; message?: string }>(endpoint, {
        ...draft,
        // A wildcard may cover individual ChatGPT origins that have no separate row.
        ...(callbacksChanged && {
          callbackOrigins: origins,
          chatgptCallbackOrigins: origins.filter((_, i) => rows[i].chatgpt),
        }),
      });
      if (!response.success) {
        showToast(response.message ?? t('settings.mcpEvents.saveFailed'), 'error');
        return;
      }
      await load();
      showToast(t('settings.systemConfigUpdated'), 'success');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    setBusy(true);
    try {
      const response = await apiDelete<{ success: boolean }>(`${endpoint}/subscriptions/${id}`);
      if (!response.success) {
        showToast(t('settings.mcpEvents.revokeFailed'), 'error');
        return;
      }
      setData(
        (current) =>
          current && {
            ...current,
            subscriptions: current.subscriptions.filter((subscription) => subscription.id !== id),
          },
      );
    } finally {
      setBusy(false);
    }
  };

  const candidates = new Map(
    servers.flatMap(({ config, name }) => (config?.id ? [[config.id, name]] : [])),
  );
  const configured = new Set([
    ...(draft?.disabledEvents ?? []).map((e) => e.serverId),
    ...(draft?.serverIds ?? []),
    ...(draft?.relayServerIds ?? []),
    ...(draft?.streamServerIds ?? []),
    ...(draft?.bridgeServerIds ?? []),
  ]);
  for (const id of configured) {
    if (!candidates.has(id)) candidates.set(id, id);
  }

  const term = query.trim().toLowerCase();
  const visible = [...candidates].filter(
    ([id, name]) =>
      (!configuredOnly || configured.has(id)) &&
      (name.toLowerCase().includes(term) || id.toLowerCase().includes(term)),
  );

  return (
    <SettingsCard
      id={section}
      title={t('settings.mcpEvents.title')}
      description={t('settings.mcpEvents.description')}
      highlighted={highlighted}
    >
      {loadFailed && <p role="alert">{t('settings.mcpEvents.loadFailed')}</p>}
      {!!data?.cancellationFailures && (
        <p role="alert">
          {t('settings.mcpEvents.cancelFailed', { count: data.cancellationFailures })}
        </p>
      )}
      {data && !data.available && <p role="status">{t('settings.mcpEvents.unavailable')}</p>}
      {data?.available && draft && (
        <div className="space-y-3">
          <SettingsToggleRow
            label={t('settings.mcpEvents.enabled')}
            checked={draft.enabled}
            disabled={busy}
            onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
          />
          <SettingsToggleRow
            label={t('settings.mcpEvents.preserveEventNames')}
            checked={draft.preserveEventNames ?? false}
            disabled={busy}
            onCheckedChange={(preserveEventNames) => setDraft({ ...draft, preserveEventNames })}
          />
          <SettingsToggleRow
            label={t('settings.mcpEvents.resourceUpdates')}
            description={t('settings.mcpEvents.resourceUpdatesHelp')}
            checked={draft.resourceUpdates ?? false}
            disabled={busy}
            onCheckedChange={(resourceUpdates) => setDraft({ ...draft, resourceUpdates })}
          />
          {draft.serverIds.length > 0 && (
            <SettingsRow
              label={t('settings.mcpEvents.authorizationUrl')}
              htmlFor="events-authorization-url"
            >
              <input
                id="events-authorization-url"
                className="hub-input w-full"
                type="url"
                disabled={busy}
                value={draft.authorizationUrl}
                onChange={(event) => setDraft({ ...draft, authorizationUrl: event.target.value })}
              />
            </SettingsRow>
          )}
          {draft.relayServerIds.length > 0 && (
            <SettingsRow label={t('settings.mcpEvents.relayUrl')} htmlFor="events-relay-url">
              <input
                id="events-relay-url"
                className="hub-input w-full"
                type="url"
                disabled={busy}
                value={draft.relayUrl}
                onChange={(event) => setDraft({ ...draft, relayUrl: event.target.value })}
              />
            </SettingsRow>
          )}
          <fieldset
            disabled={busy}
            className="min-w-0 rounded-lg border border-[var(--hub-line)] p-3.5"
          >
            <div className="flex flex-wrap items-center gap-3">
              <input
                type="search"
                id="events-search"
                className="hub-input min-w-0 flex-1 basis-44"
                placeholder={t('settings.mcpEvents.search')}
                aria-label={t('settings.mcpEvents.search')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  id="events-configured"
                  checked={configuredOnly}
                  onChange={(event) => setConfiguredOnly(event.target.checked)}
                />
                {t('settings.mcpEvents.configuredOnly')}
              </label>
              <span role="status" className="text-xs tabular-nums">
                {visible.length} / {candidates.size}
              </span>
            </div>
            {!visible.length && (
              <p className="mt-3 text-sm">
                {candidates.size
                  ? t('builtinPublication.noResults')
                  : t('settings.mcpEvents.noServers')}
              </p>
            )}
            <div className="max-h-[min(24rem,50vh)] overflow-y-auto">
              {visible.length > 0 && (
                <div className="sticky top-0 hidden grid-cols-[1fr_1.4fr_1.4fr] gap-2 bg-[var(--hub-surface)] py-2 text-xs lg:grid">
                  <span />
                  <span>{t('settings.mcpEvents.trustedServers')}</span>
                  <span>{t('settings.mcpEvents.streamServers')}</span>
                </div>
              )}
              {visible.map(([id, name]) => (
                <div
                  key={id}
                  className="grid min-w-0 items-center gap-2 border-t border-[var(--hub-line)] py-2 lg:grid-cols-[1fr_1.4fr_1.4fr]"
                >
                  <span className="min-w-0 break-all text-sm font-medium">{name}</span>
                  <label className="min-w-0">
                    <span className="text-xs lg:hidden">
                      {t('settings.mcpEvents.trustedServers')}
                    </span>
                    <Select
                      className="w-full min-w-0 max-w-full"
                      aria-label={t('settings.mcpEvents.trustedServers') + ' · ' + name}
                      disabled={busy}
                      value={
                        draft.relayServerIds.includes(id)
                          ? 'relay'
                          : draft.serverIds.includes(id)
                            ? 'direct'
                            : 'off'
                      }
                      onChange={(nextValue) =>
                        setDraft({
                          ...draft,
                          serverIds:
                            nextValue === 'direct'
                              ? [...draft.serverIds, id]
                              : draft.serverIds.filter((serverId) => serverId !== id),
                          relayServerIds:
                            nextValue === 'relay'
                              ? [...draft.relayServerIds, id]
                              : draft.relayServerIds.filter((serverId) => serverId !== id),
                        })
                      }
                      options={[
                        { value: 'off', label: t('settings.mcpEvents.modeOff') },
                        { value: 'direct', label: t('settings.mcpEvents.modeDirect') },
                        { value: 'relay', label: t('settings.mcpEvents.modeRelay') },
                      ]}
                    />
                  </label>
                  <label className="min-w-0">
                    <span className="text-xs lg:hidden">
                      {t('settings.mcpEvents.streamServers')}
                    </span>
                    <Select
                      className="w-full min-w-0 max-w-full"
                      aria-label={t('settings.mcpEvents.streamServers') + ' · ' + name}
                      disabled={busy}
                      value={
                        draft.bridgeServerIds?.includes(id)
                          ? draft.streamServerIds?.includes(id)
                            ? 'bridge'
                            : 'webhook'
                          : draft.streamServerIds?.includes(id)
                            ? 'push'
                            : 'off'
                      }
                      onChange={(mode) => {
                        const streams = (draft.streamServerIds ?? []).filter((key) => key !== id);
                        const bridges = (draft.bridgeServerIds ?? []).filter((key) => key !== id);
                        setDraft({
                          ...draft,
                          streamServerIds:
                            mode === 'push' || mode === 'bridge' ? [...streams, id] : streams,
                          bridgeServerIds:
                            mode === 'webhook' || mode === 'bridge' ? [...bridges, id] : bridges,
                        });
                      }}
                      options={[
                        { value: 'off', label: t('settings.mcpEvents.modeOff') },
                        { value: 'push', label: t('settings.mcpEvents.push') },
                        { value: 'webhook', label: 'Webhook' },
                        { value: 'bridge', label: `${t('settings.mcpEvents.push')} + Webhook` },
                      ]}
                    />
                  </label>
                  <EventControls id={id} name={name} draft={draft} onChange={setDraft} />
                </div>
              ))}
            </div>
          </fieldset>
          <fieldset className="min-w-0 space-y-2" disabled={busy}>
            <legend className="text-sm font-medium">
              {t('settings.mcpEvents.callbackOrigins')}
            </legend>
            <p id="events-origin-help" className="text-xs text-[var(--hub-ink-3)]">
              {t('settings.mcpEvents.callbackOriginsHelp')}
            </p>
            <p id="events-compatibility-help" className="text-xs text-[var(--hub-ink-3)]">
              {t('settings.mcpEvents.compatibilityHelp')}
            </p>
            {rows.map((row, i) => (
              <div
                key={i}
                className="grid grid-cols-[1fr_auto] gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
              >
                <input
                  className="hub-input col-span-2 min-w-0 w-full sm:col-span-1 aria-invalid:ring-1 aria-invalid:ring-red-500"
                  aria-invalid={invalid[i] || origins.indexOf(origins[i]) !== i}
                  aria-describedby="events-origin-help"
                  aria-label={t('settings.mcpEvents.callbackOrigins') + ' ' + (i + 1)}
                  type="url"
                  placeholder="https://hooks.example.org"
                  value={row.origin}
                  onChange={(event) => updateRow(i, { origin: event.target.value })}
                />
                <Select
                  aria-describedby="events-compatibility-help"
                  aria-label={t('settings.mcpEvents.compatibility') + ' ' + (i + 1)}
                  disabled={busy}
                  value={row.chatgpt ? 'chatgpt' : 'standard'}
                  onChange={(nextValue) => updateRow(i, { chatgpt: nextValue === 'chatgpt' })}
                  options={[
                    { value: 'standard', label: t('settings.mcpEvents.standardMcp') },
                    { value: 'chatgpt', label: 'ChatGPT' },
                  ]}
                />
                <button
                  type="button"
                  className="hub-btn"
                  aria-label={t('common.remove') + ' ' + (row.origin || i + 1)}
                  onClick={() => setRows(rows.filter((_, index) => index !== i))}
                >
                  {t('common.remove')}
                </button>
              </div>
            ))}
            {duplicate && (
              <p role="alert" className="text-sm">
                {t('settings.mcpEvents.duplicateOrigin')}
              </p>
            )}
            <button
              type="button"
              className="hub-btn"
              disabled={rows.length >= 100}
              onClick={() => setRows([...rows, { origin: '', chatgpt: false }])}
            >
              {t('settings.mcpEvents.addOrigin')}
            </button>
          </fieldset>
          <SettingsRow label={t('settings.mcpEvents.maxLifetime')} htmlFor="events-max-lifetime">
            <input
              id="events-max-lifetime"
              className="hub-input w-full"
              type="number"
              min={1}
              max={86400}
              disabled={busy}
              value={draft.maxTtlMs === 0 ? '' : draft.maxTtlMs / 1000}
              onChange={(event) =>
                setDraft({ ...draft, maxTtlMs: Number(event.target.value) * 1000 })
              }
            />
          </SettingsRow>
          <p className="text-xs text-[var(--hub-ink-3)]">{t('settings.mcpEvents.saveRevokes')}</p>
          <SettingsSaveBar
            dirty={dirty}
            saving={busy}
            saveDisabled={callbacksChanged && (invalid.some(Boolean) || duplicate)}
            onSave={() => void save()}
            onDiscard={() => {
              setDraft(data.settings);
              setRows(callbackRows(data.settings));
            }}
          />
        </div>
      )}
      {data?.available && (
        <div className="mt-4 space-y-2">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-medium">{t('settings.mcpEvents.subscriptions')}</h3>
            <button
              type="button"
              className="hub-btn"
              disabled={busy || dirty}
              onClick={() => void load()}
            >
              {t('settings.mcpEvents.refresh')}
            </button>
          </div>
          {!data.subscriptions.length && (
            <p className="text-sm text-[var(--hub-ink-3)]">
              {t('settings.mcpEvents.noSubscriptions')}
            </p>
          )}
          {data.subscriptions.map((subscription) => (
            <div
              key={subscription.id}
              className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hub-line)] py-2"
            >
              <div className="min-w-0 break-words text-sm">
                <p className="font-medium">{subscription.event}</p>
                <p>
                  {subscription.delivery && (
                    <>
                      {subscription.delivery === 'push' ? t('settings.mcpEvents.push') : 'Webhook'}{' '}
                      ·{' '}
                    </>
                  )}
                  {subscription.streamStatus && (
                    <>
                      {t(
                        subscription.streamStatus === 'reconnecting'
                          ? 'server.reconnecting'
                          : 'status.' + subscription.streamStatus,
                      )}{' '}
                      ·{' '}
                    </>
                  )}
                  {subscription.group} / {subscription.server} ·{' '}
                  {new Date(subscription.expiresAt).toLocaleString()}
                </p>
              </div>
              <button
                type="button"
                className="hub-btn"
                disabled={busy}
                aria-label={t('settings.mcpEvents.revokeEvent', { event: subscription.event })}
                onClick={() => void revoke(subscription.id)}
              >
                {t('settings.mcpEvents.revoke')}
              </button>
            </div>
          ))}
        </div>
      )}
    </SettingsCard>
  );
}
