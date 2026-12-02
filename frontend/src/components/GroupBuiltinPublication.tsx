import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BuiltinPrompt, BuiltinResource } from '@/types';

export type BuiltinPublicationItem =
  | Pick<BuiltinPrompt, 'id' | 'name' | 'groupIds'>
  | Pick<BuiltinResource, 'id' | 'name' | 'uri' | 'groupIds'>;
export const builtinKinds = ['prompts', 'resources'] as const;
export type BuiltinKind = (typeof builtinKinds)[number];
export type BuiltinCatalog = Record<BuiltinKind, BuiltinPublicationItem[]>;
export type BuiltinSelection = Record<BuiltinKind, Record<string, boolean>>;

interface Props {
  groupId?: string;
  catalog?: BuiltinCatalog;
  error: string | null;
  selection: BuiltinSelection;
  onChange: (kind: BuiltinKind, id: string, selected: boolean) => void;
}

export default function GroupBuiltinPublication({
  groupId,
  catalog,
  error,
  selection,
  onChange,
}: Props) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();

  if (error)
    return (
      <p role="alert" className="hub-sub">
        {error}
      </p>
    );
  if (!catalog)
    return (
      <p role="status" className="hub-sub">
        {t('app.loading')}
      </p>
    );

  return (
    <div className="space-y-4">
      <p className="hub-sub">{t('builtinPublication.groupHelp')}</p>
      <input
        className="hub-input w-full"
        type="search"
        aria-label={t('common.search')}
        placeholder={t('common.search')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {builtinKinds.map((kind) => {
        const items = catalog[kind].filter((item) =>
          [item.name, 'uri' in item ? item.uri : undefined].some((value) =>
            value?.toLowerCase().includes(search),
          ),
        );
        return (
          <section
            key={kind}
            aria-labelledby={`group-builtin-${kind}`}
            className="overflow-hidden rounded-lg border border-[var(--hub-line)]"
          >
            <h3
              id={`group-builtin-${kind}`}
              className="border-b border-[var(--hub-line)] bg-[var(--hub-bg-2)] px-3 py-2 text-sm font-semibold"
            >
              {t(kind === 'prompts' ? 'nav.prompts' : 'nav.resources')}
            </h3>
            {items.length ? (
              <ul className="divide-y divide-[var(--hub-line-2)]">
                {items.map((item) => {
                  const selected =
                    selection[kind][item.id] ??
                    (groupId !== undefined && Boolean(item.groupIds?.includes(groupId)));
                  const uri = 'uri' in item ? item.uri : undefined;
                  return (
                    <li key={item.id}>
                      <label className="flex cursor-pointer items-start gap-3 px-3 py-2.5 hover:bg-[var(--hub-bg-2)]">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={selected}
                          onChange={(event) => onChange(kind, item.id, event.target.checked)}
                        />
                        <span className="min-w-0 wrap-anywhere">
                          <span className="block font-medium">{item.name || uri}</span>
                          {uri && item.name && item.name !== uri && (
                            <span className="hub-sub block">{uri}</span>
                          )}
                          {item.groupIds == null && (
                            <span className="hub-sub block">
                              {t(
                                selected
                                  ? 'builtinPublication.restrict'
                                  : 'builtinPublication.globalStatus',
                              )}
                            </span>
                          )}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="hub-sub px-3 py-2.5">
                {t(
                  catalog[kind].length
                    ? 'builtinPublication.noResults'
                    : kind === 'prompts'
                      ? 'builtinPrompts.noPrompts'
                      : 'builtinResources.noResources',
                )}
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}
