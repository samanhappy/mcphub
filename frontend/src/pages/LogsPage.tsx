import React from 'react';
import { useTranslation } from 'react-i18next';
import LogViewer from '../components/LogViewer';
import { useLogs } from '../services/logService';

const LogsPage: React.FC = () => {
  const { t } = useTranslation();
  const { logs, loading, error, clearLogs } = useLogs();

  return (
    // 100dvh minus 48px topbar, 24px content top padding and a 24px bottom
    // gutter; -mb-10 cancels the shared wrapper's 64px bottom padding.
    <div className="-mb-10 flex h-[calc(100dvh-96px)] flex-col">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3">
        <h1 className="hub-h1">{t('pages.logs.title')}</h1>
        <p className="hub-sub">
          <span className="hub-num">{logs.length}</span> {t('common.countEntry', { count: logs.length })}
        </p>
      </div>
      <div className="hub-card flex min-h-0 flex-1 flex-col overflow-hidden">
        <LogViewer logs={logs} isLoading={loading} error={error} onClear={clearLogs} />
      </div>
    </div>
  );
};

export default LogsPage;
