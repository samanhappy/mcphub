import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FakeIpException } from '../../../src/types/network.js';
import type { Server } from '@/types';
import { Select } from './ui/Select';

interface Props {
  value: FakeIpException[];
  servers: Server[];
  loading: boolean;
  onSave: (rules: FakeIpException[]) => Promise<boolean>;
}

export default function FakeIpExceptionsSettings({ value, servers, loading, onSave }: Props) {
  const { t } = useTranslation();
  const [rules, setRules] = useState(value);
  useEffect(() => setRules(value), [value]);
  const availableServers = servers.filter((server) => server.config?.id);
  const update = (index: number, patch: Partial<FakeIpException>) =>
    setRules((current) => current.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)));

  return (
    <form
      aria-labelledby="fake-ip-heading"
      className="space-y-3 rounded-lg border border-[var(--hub-line)] bg-[var(--hub-bg-2)] px-3.5 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        void onSave(rules);
      }}
    >
      <div>
        <h3 id="fake-ip-heading" className="text-[13px] font-medium text-[var(--hub-ink)]">
          {t('settings.fakeIp.title')}
        </h3>
        <p className="mt-0.5 text-xs leading-relaxed text-[var(--hub-ink-3)]">
          {t('settings.fakeIp.description')}
        </p>
        <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
          {t('settings.fakeIp.warning')}
        </p>
      </div>
      {rules.length === 0 && (
        <p className="text-xs text-[var(--hub-ink-3)]">{t('settings.fakeIp.empty')}</p>
      )}
      {rules.map((rule, index) => (
        <div key={index} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
          <div className="min-w-0">
            <label
              htmlFor={`fake-ip-server-${index}`}
              className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
            >
              {t('settings.fakeIp.server')}
            </label>
            <Select
              id={`fake-ip-server-${index}`}
              className="w-full min-w-0"
              value={rule.serverId}
              required
              disabled={loading}
              mutedWhenEmpty
              onChange={(nextValue) => update(index, { serverId: nextValue })}
              options={[
                { value: '', label: t('settings.fakeIp.selectServer') },
                ...(rule.serverId &&
                !availableServers.some((server) => server.config?.id === rule.serverId)
                  ? [
                      {
                        value: rule.serverId,
                        label: t('settings.fakeIp.unavailable', { id: rule.serverId }),
                      },
                    ]
                  : []),
                ...availableServers.map((server) => ({
                  value: server.config!.id!,
                  label: server.name,
                })),
              ]}
            />
          </div>
          <div className="min-w-0">
            <label
              htmlFor={`fake-ip-host-${index}`}
              className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
            >
              {t('settings.fakeIp.hostname')}
            </label>
            <input
              id={`fake-ip-host-${index}`}
              className="hub-input mono min-w-0"
              value={rule.hostname}
              placeholder="mcp.example.com"
              required
              maxLength={253}
              pattern={
                '(?![0-9.]+$)[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?)+'
              }
              title={t('settings.fakeIp.hostnameHint')}
              disabled={loading}
              autoCapitalize="none"
              spellCheck={false}
              onChange={(event) =>
                update(index, { hostname: event.target.value.toLowerCase().trim() })
              }
            />
          </div>
          <button
            type="button"
            className="hub-btn danger w-full sm:w-auto"
            aria-label={t('settings.fakeIp.remove', { index: index + 1 })}
            disabled={loading}
            onClick={() => setRules((current) => current.filter((_, i) => i !== index))}
          >
            {t('common.delete')}
          </button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2 pt-1">
        <button
          type="button"
          className="hub-btn"
          disabled={loading}
          onClick={() => setRules((current) => [...current, { serverId: '', hostname: '' }])}
        >
          {t('settings.fakeIp.add')}
        </button>
        <button type="submit" className="hub-btn primary" disabled={loading}>
          {t('common.save')}
        </button>
      </div>
    </form>
  );
}
