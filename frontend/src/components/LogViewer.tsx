import React, { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { LogEntry } from '../services/logService';
import { Switch } from './ui/ToggleGroup';
import { Badge } from './ui/Badge';
import { Select } from './ui/Select';
import { useTranslation } from 'react-i18next';

interface LogViewerProps {
  logs: LogEntry[];
  isLoading?: boolean;
  error?: Error | null;
  // Omit to hide the Clear button.
  onClear?: () => void;
  // The upstream server the logs are filtered to, if any.
  serverName?: string;
  // Upstream server names offered in the toolbar server filter dropdown.
  serverNames?: string[];
  // Called with a server name (or '' for all) when selecting from the dropdown or clicking a badge.
  onSelectServer?: (serverName: string) => void;
}

const LogViewer: React.FC<LogViewerProps> = ({
  logs,
  isLoading = false,
  error = null,
  onClear,
  serverName,
  serverNames,
  onSelectServer,
}) => {
  const { t } = useTranslation();
  const logContainerRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [filter, setFilter] = useState<string>('');
  const [typeFilter, setTypeFilter] = useState<Array<'info' | 'error' | 'warn' | 'debug'>>(['info', 'error', 'warn', 'debug']);
  const [sourceFilter, setSourceFilter] = useState<Array<'main' | 'child'>>(['main', 'child']);

  // Auto scroll to bottom when new logs come in if autoScroll is enabled
  useEffect(() => {
    if (autoScroll && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  // Filter logs based on current filter settings
  const filteredLogs = logs.filter(log => {
    const matchesText = filter ? log.message.toLowerCase().includes(filter.toLowerCase()) : true;
    const matchesType = typeFilter.includes(log.type);
    const matchesSource = sourceFilter.includes(log.source as 'main' | 'child');
    return matchesText && matchesType && matchesSource;
  });

  // Format timestamp to readable format
  const formatTimestamp = (timestamp: number) => {
    const date = new Date(timestamp);
    return date.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
  };

  // Get badge color based on log type
  const getLogTypeColor = (type: string) => {
    switch (type) {
      case 'error': return 'bg-red-400/80 text-white';
      case 'warn': return 'bg-yellow-400/80 text-gray-900';
      case 'debug': return 'bg-purple-400/80 text-white';
      case 'info': return 'bg-blue-400/80 text-white';
      default: return 'bg-blue-400/80 text-white';
    }
  };

  // Get badge color based on log source
  const getSourceColor = (source: string) => {
    switch (source) {
      case 'main': return 'bg-green-400/80 text-white';
      case 'child': return 'bg-orange-400/80 text-white';
      default: return 'bg-gray-400/80 text-white';
    }
  };

  return (
    <div className="flex flex-col h-full">
      <div
        className="bg-card px-3 py-2.5 rounded-t-md flex flex-wrap items-center justify-between gap-2 border-b"
        style={{ borderColor: 'var(--hub-line)' }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-[12px]" style={{ color: 'var(--hub-ink-2)' }}>
            {t('logs.filters')}:
          </span>

          {/* Text search filter */}
          <div
            className="hub-card flex items-center gap-2 px-2.5"
            style={{ height: 30, width: 220, background: 'var(--hub-surface)' }}
          >
            <Search size={13} style={{ color: 'var(--hub-ink-3)' }} className="shrink-0" />
            <input
              type="text"
              placeholder={t('logs.search')}
              className="flex-1 min-w-0 bg-transparent outline-none text-[13px]"
              style={{ color: 'var(--hub-ink)' }}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>

          {/* Upstream server filter */}
          {onSelectServer && serverNames && (
            <Select
              id="logs-server-filter"
              value={serverName ?? ''}
              onChange={onSelectServer}
              aria-label={t('logs.server')}
              size="sm"
              mutedWhenEmpty
              style={{ maxWidth: 200 }}
              options={[
                { value: '', label: t('logs.allServers') },
                ...serverNames.map((name) => ({ value: name, label: name })),
              ]}
            />
          )}

          {/* Log type filters */}
          <div className="flex gap-1 items-center">
            {(['debug', 'info', 'error', 'warn'] as const).map(type => (
              <Badge
                key={type}
                variant={typeFilter.includes(type) ? 'default' : 'outline'}
                className={`cursor-pointer ${typeFilter.includes(type) ? getLogTypeColor(type) : ''}`}
                onClick={() => {
                  if (typeFilter.includes(type)) {
                    setTypeFilter(prev => prev.filter(t => t !== type));
                  } else {
                    setTypeFilter(prev => [...prev, type]);
                  }
                }}
              >
                {type}
              </Badge>
            ))}
          </div>

          {/* Log source filters */}
          <div className="flex gap-1 items-center ml-2">
            {(['main', 'child'] as const).map(source => (
              <Badge
                key={source}
                variant={sourceFilter.includes(source) ? 'default' : 'outline'}
                className={`cursor-pointer ${sourceFilter.includes(source) ? getSourceColor(source) : ''}`}
                onClick={() => {
                  if (sourceFilter.includes(source)) {
                    setSourceFilter(prev => prev.filter(s => s !== source));
                  } else {
                    setSourceFilter(prev => [...prev, source]);
                  }
                }}
              >
                {source === 'main' ? t('logs.mainProcess') : t('logs.childProcess')}
              </Badge>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-1.5 text-[13px]" style={{ color: 'var(--hub-ink-2)' }}>
            <Switch
              id="logs-auto-scroll"
              size="compact"
              checked={autoScroll}
              onCheckedChange={setAutoScroll}
            />
            <label htmlFor="logs-auto-scroll" className="cursor-pointer select-none">
              {t('logs.autoScroll')}
            </label>
          </div>
          {onClear && (
            <button
              type="button"
              onClick={onClear}
              className="hub-btn"
              disabled={isLoading || logs.length === 0}
            >
              {t('logs.clearLogs')}
            </button>
          )}
        </div>
      </div>

      <div
        ref={logContainerRef}
        className="flex-grow min-h-0 p-2 overflow-auto bg-card rounded-b-md font-mono text-sm"
      >
        {isLoading ? (
          <div className="flex justify-center items-center h-full">
            <span>{t('logs.loading')}</span>
          </div>
        ) : error ? (
          <div className="text-red-500 p-2">
            {error.message}
          </div>
        ) : filteredLogs.length === 0 ? (
          <div className="text-center text-muted-foreground p-8">
            {filter || typeFilter.length < 4 || sourceFilter.length < 2
              ? t('logs.noMatch')
              : serverName
                ? t('logs.noServerLogs', { server: serverName })
                : t('logs.noLogs')}
          </div>
        ) : (
          filteredLogs.map((log, index) => (
            <div
              key={`${log.timestamp}-${index}`}
              className={`py-1 ${log.type === 'error' ? 'text-red-500' :
                log.type === 'warn' ? 'text-yellow-500' : ''
                }`}
            >
              <span className="text-gray-400">[{formatTimestamp(log.timestamp)}]</span>
              <Badge className={`ml-2 mr-1 ${getLogTypeColor(log.type)}`}>
                {log.type}
              </Badge>
              <Badge
                variant="default"
                className={`mr-2 ${getSourceColor(log.source)}`}
              >
                {log.source === 'main' ? t('logs.main') : t('logs.child')}
                {log.processId ? ` (${log.processId})` : ''}
              </Badge>
              {log.serverName &&
                (onSelectServer && log.serverName !== serverName ? (
                  <button
                    type="button"
                    onClick={() => onSelectServer(log.serverName!)}
                    title={t('logs.filterByServer', { server: log.serverName })}
                    aria-label={t('logs.filterByServer', { server: log.serverName })}
                    className="mr-2 align-middle"
                  >
                    <Badge variant="outline" className="cursor-pointer">
                      {log.serverName}
                    </Badge>
                  </button>
                ) : (
                  <Badge variant="outline" className="mr-2">
                    {log.serverName}
                  </Badge>
                ))}
              <span className="whitespace-pre-wrap">{log.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
};

export default LogViewer;