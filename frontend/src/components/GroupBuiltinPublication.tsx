import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiGet, apiPut } from '@/utils/fetchInterceptor';
import type { ApiResponse } from '@/types';

type Item = { id: string; name?: string; uri?: string; groupIds?: string[] | null };
type Kind = 'prompts' | 'resources';
const kinds: Kind[] = ['prompts', 'resources'];

export default function GroupBuiltinPublication({ groupId }: { groupId: string }) {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<Record<Kind, Item[]>>({ prompts: [], resources: [] });
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    Promise.all(
      kinds.map((kind) => apiGet<ApiResponse<Item[]>>('/' + kind, { signal: controller.signal })),
    )
      .then(([p, r]) => {
        if (controller.signal.aborted) return;
        if (!p.success || !r.success)
          throw new Error(p.message || r.message || t('builtinPublication.failed'));
        setCatalog({ prompts: p.data ?? [], resources: r.data ?? [] });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [t]);
  async function toggle(kind: Kind, item: Item) {
    setBusy(true);
    setError('');
    try {
      const result = await apiPut<ApiResponse<Item>>(
        '/' + kind + '/' + item.id + '/groups/' + groupId,
        { linked: !item.groupIds?.includes(groupId) },
      );
      const updated = result.data;
      if (!result.success || !updated)
        throw new Error(result.message || t('builtinPublication.failed'));
      setCatalog((prev) => ({
        ...prev,
        [kind]: prev[kind].map((entry) => (entry.id === item.id ? updated : entry)),
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('builtinPublication.failed'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-3">
      <p className="hub-sub">{t('builtinPublication.immediate')}</p>
      <input
        className="hub-input"
        type="search"
        aria-label={t('common.search')}
        placeholder={t('common.search')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {error && <p role="alert">{error}</p>}
      {kinds.map((kind) => (
        <section key={kind}>
          <h3>{t(kind === 'prompts' ? 'nav.prompts' : 'nav.resources')}</h3>
          {catalog[kind]
            .filter((item) =>
              [item.name, item.uri].some((value) =>
                value?.toLowerCase().includes(query.trim().toLowerCase()),
              ),
            )
            .map((item) => (
              <div className="flex justify-between items-center gap-2 py-1" key={item.id}>
                <span>{item.name || item.uri}</span>
                <button
                  type="button"
                  className="skill-tab"
                  disabled={busy}
                  onClick={() => void toggle(kind, item)}
                >
                  {t(
                    item.groupIds == null
                      ? 'builtinPublication.restrict'
                      : item.groupIds.includes(groupId)
                        ? 'common.remove'
                        : 'groups.add',
                  )}
                </button>
              </div>
            ))}
        </section>
      ))}
    </div>
  );
}
