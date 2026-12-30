import UserGroupSelection from './UserGroupSelection';
import { Select } from '@/components/ui/Select';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Group } from '@/types';
import { apiGet } from '@/utils/fetchInterceptor';

type Access = Pick<Group, 'visibility' | 'sharedWithUserGroups' | 'sharedWithUsers'>;

export default function GroupVisibilityFields({
  groupId,
  defaultExpanded = false,
  value,
  onChange,
}: {
  groupId?: string;
  defaultExpanded?: boolean;
  value: Access;
  onChange: (access: Access) => void;
}) {
  const { t } = useTranslation();
  const [users, setUsers] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [userGroups, setUserGroups] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [isAdvancedExpanded, setIsAdvancedExpanded] = useState(defaultExpanded);
  useEffect(() => {
    if (!groupId || value.visibility !== 'group') return;
    let cancelled = false;
    setLoading(true);
    setError(false);
    apiGet<{ success: boolean; data?: string[]; userGroups?: string[] }>(
      `/groups/${encodeURIComponent(groupId)}/share-candidates`,
    )
      .then((result) => {
        if (cancelled) return;
        if (result.success && Array.isArray(result.data)) {
          setUsers(result.data);
          setUserGroups(result.userGroups || []);
        } else setError(true);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [groupId, value.visibility]);
  const selected = value.sharedWithUsers || [];
  const candidates = [...new Set([...users, ...selected])]
    .sort()
    .filter((username) => username.toLowerCase().includes(search.toLowerCase()));
  const selectedUsers = new Set(selected);
  const allCandidatesSelected =
    candidates.length > 0 && candidates.every((username) => selectedUsers.has(username));
  const noCandidatesSelected =
    candidates.length === 0 || candidates.every((username) => !selectedUsers.has(username));

  const toggleSharedUser = (username: string) => {
    const nextSelected = new Set(selected);
    if (nextSelected.has(username)) {
      nextSelected.delete(username);
    } else {
      nextSelected.add(username);
    }
    onChange({ sharedWithUsers: Array.from(nextSelected) });
  };

  return (
    <div>
      <div
        className={`flex items-center justify-between cursor-pointer bg-[var(--hub-bg-2)] hover:bg-[var(--hub-surface-hover)] p-3 border border-[var(--hub-line)] ${
          isAdvancedExpanded ? 'rounded-t-lg' : 'rounded-lg'
        }`}
        onClick={() => setIsAdvancedExpanded(!isAdvancedExpanded)}
      >
        <h3 className="text-sm font-medium text-[var(--hub-ink)]">
          {t('server.sectionAdvanced', 'Advanced Options')}
        </h3>
        <span className="text-[var(--hub-ink-3)] text-sm">{isAdvancedExpanded ? '▼' : '▶'}</span>
      </div>

      {isAdvancedExpanded && (
        <div className="border border-[var(--hub-line)] rounded-b-lg p-4 bg-[var(--hub-surface)] border-t-0">
          <label
            htmlFor="group-visibility"
            className="block text-sm font-medium mb-1.5 text-[var(--hub-ink-2)]"
          >
            {t('server.visibility')}
          </label>
          <Select
            id="group-visibility"
            className="w-full"
            value={value.visibility || ''}
            onChange={(nextValue) =>
              onChange({ visibility: nextValue as Group['visibility'] })
            }
            options={[
              ...(!value.visibility
                ? [{ value: '', label: t('groups.legacyVisibility'), disabled: true }]
                : []),
              { value: 'private', label: t('server.visibilityPrivate') },
              { value: 'group', label: t('server.visibilityGroup') },
              { value: 'public', label: t('server.visibilityPublic') },
            ]}
          />
          <p className="hub-sub mt-1">{t('groups.visibilityDescription')}</p>
          {!value.visibility && (
            <p className="text-sm text-amber-600">{t('groups.legacyVisibilityHint')}</p>
          )}
          {value.visibility === 'group' && (
            <div className="mt-4 rounded border border-[var(--hub-line)] p-3">
              <UserGroupSelection
                options={userGroups}
                selected={value.sharedWithUserGroups || []}
                disabled={loading || error || !groupId}
                onChange={(sharedWithUserGroups) => onChange({ sharedWithUserGroups })}
              />
              <div className="text-sm font-medium text-[var(--hub-ink-2)]">
                {t('server.shareWithUsers')}
              </div>
              <p className="text-xs text-[var(--hub-ink-3)] mt-1 mb-3">
                {t('server.shareWithUsersDescription')}
              </p>
              {!groupId ? (
                <p className="text-sm text-[var(--hub-ink-3)]">{t('groups.shareAfterCreate')}</p>
              ) : (
                <>
                  {loading && (
                    <p className="text-sm text-[var(--hub-ink-3)]">{t('server.shareCandidatesLoading')}</p>
                  )}
                  {error && (
                    <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                      {t('server.shareCandidatesError')}
                    </p>
                  )}
                  {!loading && !error && candidates.length === 0 && (
                    <p className="text-sm text-[var(--hub-ink-3)]">
                      {search ? t('server.noMatchingShareUsers') : t('server.noShareCandidates')}
                    </p>
                  )}
                  {candidates.length > 0 && (
                    <>
                      <div className="mb-3 space-y-2">
                        <label
                          htmlFor="group-share-search"
                          className="block text-xs font-medium text-[var(--hub-ink-2)]"
                        >
                          {t('server.shareUserSearchLabel')}
                        </label>
                        <input
                          id="group-share-search"
                          type="search"
                          value={search}
                          onChange={(event) => setSearch(event.target.value)}
                          placeholder={t('server.shareUserSearchPlaceholder')}
                          className="hub-input text-sm"
                        />
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              onChange({
                                sharedWithUsers: [...new Set([...selected, ...candidates])],
                              })
                            }
                            disabled={allCandidatesSelected}
                            className="hub-btn text-sm"
                          >
                            {t('server.selectAllShareUsers')}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              onChange({
                                sharedWithUsers: selected.filter(
                                  (name) => !candidates.includes(name),
                                ),
                              })
                            }
                            disabled={noCandidatesSelected}
                            className="hub-btn text-sm"
                          >
                            {t('server.deselectAllShareUsers')}
                          </button>
                        </div>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {candidates.map((username) => (
                          <label
                            key={username}
                            className="flex items-center gap-2 rounded border border-[var(--hub-line)] px-3 py-2 text-sm text-[var(--hub-ink-2)]"
                          >
                            <input
                              type="checkbox"
                              checked={selectedUsers.has(username)}
                              onChange={() => toggleSharedUser(username)}
                            />
                            <span>{username}</span>
                          </label>
                        ))}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
