import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import LogViewer from '../components/LogViewer';
import { useLogs } from '../services/logService';
import { useServerData } from '../hooks/useServerData';

const SERVER_PARAM = 'server';

const LogsPage: React.FC = () => {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedServer = searchParams.get(SERVER_PARAM) || '';
  const { allServers } = useServerData();
  const { logs, loading, error, clearLogs } = useLogs(selectedServer || undefined);

  // Offer every configured server. A server named in the URL that is not
  // configured (for example one that was just removed) stays selectable so
  // the filter shown always matches the logs shown.
  const serverNames = useMemo(() => {
    const names = new Set(allServers.map((server) => server.name));
    if (selectedServer) names.add(selectedServer);
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [allServers, selectedServer]);

  const selectServer = (serverName: string) => {
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        if (serverName) {
          next.set(SERVER_PARAM, serverName);
        } else {
          next.delete(SERVER_PARAM);
        }
        return next;
      },
      { replace: true },
    );
  };

  return (
    // 100dvh minus 48px topbar, 24px content top padding and a 24px bottom
    // gutter; -mb-10 cancels the shared wrapper's 64px bottom padding.
    <div className="-mb-10 flex h-[calc(100dvh-96px)] flex-col">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3">
        <h1 className="hub-h1">{t('pages.logs.title')}</h1>
        <p className="hub-sub">
          <span className="hub-num">{logs.length}</span>{' '}
          {t('common.countEntry', { count: logs.length })}
        </p>
      </div>
      <div className="hub-card flex min-h-0 flex-1 flex-col overflow-hidden">
        <LogViewer
          logs={logs}
          isLoading={loading}
          error={error}
          // DELETE /logs clears every server's history, so it is only offered unfiltered.
          onClear={selectedServer ? undefined : clearLogs}
          serverName={selectedServer || undefined}
          serverNames={serverNames}
          onSelectServer={selectServer}
        />
      </div>
    </div>
  );
};

export default LogsPage;
