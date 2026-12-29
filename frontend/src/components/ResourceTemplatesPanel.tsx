import React, { useEffect, useMemo, useState } from 'react';
import { apiGet, apiPost } from '../utils/fetchInterceptor';
import { expandUriTemplate, extractTemplateVariables } from '../utils/uriTemplate';

export interface ResourceTemplateItem {
  serverName: string;
  uriTemplate: string;
  name?: string;
  description?: string;
  mimeType?: string;
  enabled?: boolean;
}

interface ServerWithTemplates {
  name: string;
  status?: string;
  resourceTemplates?: Array<{
    uriTemplate: string;
    name?: string;
    description?: string;
    mimeType?: string;
    enabled?: boolean;
  }>;
}

interface ReadResult {
  uri: string;
  content?: string;
  error?: string;
  loading?: boolean;
}

export const ResourceTemplatesPanel: React.FC = () => {
  const [templates, setTemplates] = useState<ResourceTemplateItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [valuesByKey, setValuesByKey] = useState<Record<string, Record<string, string>>>({});
  const [resultsByKey, setResultsByKey] = useState<Record<string, ReadResult>>({});

  useEffect(() => {
    let active = true;
    const fetchTemplates = async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await apiGet<{ success: boolean; data?: ServerWithTemplates[]; message?: string }>(
          '/servers',
        );
        if (!active) return;
        if (!res.success || !Array.isArray(res.data)) {
          setLoadError(res.message || 'Failed to load resource templates');
          return;
        }
        const items: ResourceTemplateItem[] = [];
        for (const server of res.data) {
          for (const tpl of server.resourceTemplates ?? []) {
            if (tpl.enabled === false) continue;
            items.push({
              serverName: server.name,
              uriTemplate: tpl.uriTemplate,
              name: tpl.name,
              description: tpl.description,
              mimeType: tpl.mimeType,
              enabled: tpl.enabled,
            });
          }
        }
        setTemplates(items);
      } catch (err) {
        if (active) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load resource templates');
        }
      } finally {
        if (active) setLoading(false);
      }
    };
    fetchTemplates();
    return () => {
      active = false;
    };
  }, []);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return templates;
    return templates.filter(
      (item) =>
        item.serverName.toLowerCase().includes(q) ||
        item.uriTemplate.toLowerCase().includes(q) ||
        (item.name ?? '').toLowerCase().includes(q) ||
        (item.description ?? '').toLowerCase().includes(q),
    );
  }, [templates, filter]);

  const handleParamChange = (key: string, name: string, value: string) => {
    setValuesByKey((prev) => ({
      ...prev,
      [key]: { ...(prev[key] ?? {}), [name]: value },
    }));
  };

  const handleRead = async (key: string, item: ResourceTemplateItem) => {
    const values = valuesByKey[key] ?? {};
    const expandedUri = expandUriTemplate(item.uriTemplate, values);
    setResultsByKey((prev) => ({
      ...prev,
      [key]: { uri: expandedUri, loading: true },
    }));
    try {
      const res = await apiPost<{
        success: boolean;
        data?: { contents?: Array<{ text?: string; blob?: string }> };
        message?: string;
      }>('/resources/read', { uri: expandedUri });
      if (!res.success) {
        setResultsByKey((prev) => ({
          ...prev,
          [key]: { uri: expandedUri, error: res.message || 'Failed to read resource' },
        }));
        return;
      }
      const contents = res.data?.contents ?? [];
      const text = contents
        .map((c) => (c.text !== undefined ? c.text : c.blob ? `[binary: ${c.blob.length} chars]` : ''))
        .join('\n\n');
      setResultsByKey((prev) => ({
        ...prev,
        [key]: { uri: expandedUri, content: text || '(empty response)' },
      }));
    } catch (err) {
      setResultsByKey((prev) => ({
        ...prev,
        [key]: {
          uri: expandedUri,
          error: err instanceof Error ? err.message : 'Failed to read resource',
        },
      }));
    }
  };

  if (loading) {
    return (
      <div className="p-6 text-sm text-gray-500 dark:text-gray-400">
        Loading resource templates...
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="p-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
        {loadError}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter by server, name, or URI template..."
          className="w-full max-w-md px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
        />
        <span className="text-xs text-gray-500 dark:text-gray-400">
          {filtered.length} template{filtered.length === 1 ? '' : 's'}
        </span>
      </div>

      {filtered.length === 0 ? (
        <div className="p-8 text-center text-sm text-gray-500 dark:text-gray-400 border border-dashed border-gray-300 dark:border-gray-700 rounded-lg">
          No resource templates found.
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((item) => {
            const key = `${item.serverName}::${item.uriTemplate}`;
            const isOpen = expandedKey === key;
            const vars = extractTemplateVariables(item.uriTemplate);
            const values = valuesByKey[key] ?? {};
            const previewUri = expandUriTemplate(item.uriTemplate, values);
            const result = resultsByKey[key];

            return (
              <div
                key={key}
                className="border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 p-4"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2 py-0.5 text-xs font-medium rounded bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200">
                        {item.serverName}
                      </span>
                      <span className="font-semibold text-sm text-gray-900 dark:text-gray-100">
                        {item.name || item.uriTemplate}
                      </span>
                      {item.mimeType && (
                        <span className="text-xs text-gray-500 dark:text-gray-400">
                          {item.mimeType}
                        </span>
                      )}
                    </div>
                    <code className="block mt-1 text-xs font-mono text-gray-700 dark:text-gray-300 break-all">
                      {item.uriTemplate}
                    </code>
                    {item.description && (
                      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        {item.description}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setExpandedKey(isOpen ? null : key)}
                    className="px-3 py-1.5 text-xs font-medium rounded-md border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
                  >
                    {isOpen ? 'Close' : 'Expand & Read'}
                  </button>
                </div>

                {isOpen && (
                  <div className="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700 space-y-3">
                    {vars.length > 0 && (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        {vars.map((varName) => (
                          <label key={varName} className="block">
                            <span className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                              {varName}
                            </span>
                            <input
                              type="text"
                              value={values[varName] ?? ''}
                              onChange={(e) => handleParamChange(key, varName, e.target.value)}
                              placeholder={`Value for ${varName}`}
                              className="w-full px-3 py-1.5 text-xs font-mono border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100"
                            />
                          </label>
                        ))}
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-3 flex-wrap">
                      <code className="text-xs font-mono text-gray-600 dark:text-gray-300 break-all">
                        {previewUri}
                      </code>
                      <button
                        type="button"
                        onClick={() => handleRead(key, item)}
                        disabled={result?.loading}
                        className="px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        {result?.loading ? 'Reading...' : 'Read Resource'}
                      </button>
                    </div>

                    {result?.error && (
                      <div className="p-2.5 text-xs rounded bg-red-50 border border-red-200 text-red-700">
                        {result.error}
                      </div>
                    )}

                    {result?.content !== undefined && (
                      <pre className="p-3 text-xs font-mono rounded bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 overflow-x-auto max-h-64 whitespace-pre-wrap">
                        {result.content}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
