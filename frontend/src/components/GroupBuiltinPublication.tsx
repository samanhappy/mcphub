import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BuiltinPrompt, BuiltinResource } from '@/types';

export type BuiltinPublicationItem =
  | Pick<BuiltinPrompt, 'id' | 'name' | 'groupIds'>
  | Pick<BuiltinResource, 'id' | 'name' | 'uri' | 'groupIds'>;
export const builtinKinds = ['prompts', 'resources'] as const;
export type BuiltinKind = (typeof builtinKinds)[number];
export type BuiltinCatalog = Partial<Record<BuiltinKind, BuiltinPublicationItem[]>>;
export type BuiltinSelection = Record<BuiltinKind, Record<string, boolean>>;

interface Props {
  groupId?: string;
  kind: BuiltinKind;
  items?: BuiltinPublicationItem[];
  error: string | null;
  selection: Record<string, boolean>;
  onChange: (id: string, selected: boolean) => void;
}

export default function GroupBuiltinPublication({
  groupId,
  kind,
  items,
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
  if (!items)
    return (
      <p role="status" className="hub-sub">
        {t('app.loading')}
      </p>
    );

  const matches = items.filter((item) =>
    [item.name, 'uri' in item ? item.uri : undefined].some((value) =>
      value?.toLowerCase().includes(search),
    ),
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
      <div className="overflow-hidden rounded-lg border border-[var(--hub-line)]">
        {matches.length ? (
          <ul className="divide-y divide-[var(--hub-line-2)]">
            {matches.map((item) => {
              const selected =
                selection[item.id] ??
                (groupId !== undefined && Boolean(item.groupIds?.includes(groupId)));
              const uri = 'uri' in item ? item.uri : undefined;
              return (
                <li key={item.id}>
                  <label className="flex cursor-pointer items-start gap-3 px-3 py-2.5 hover:bg-[var(--hub-bg-2)]">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={selected}
                      onChange={(event) => onChange(item.id, event.target.checked)}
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
              items.length
                ? 'builtinPublication.noResults'
                : kind === 'prompts'
                  ? 'builtinPrompts.noPrompts'
                  : 'builtinResources.noResources',
            )}
          </p>
        )}
      </div>
    </div>
  );
}
