import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import UserGroupSelection from '@/components/UserGroupSelection';
import type { Group } from '@/types';
import { apiGet } from '@/utils/fetchInterceptor';
import { getSmartRoutingPath } from '@/utils/runtime';
import {
  buildSkillPublicationUpdate,
  skillDeliveryLabels,
  skillPublicationStatus,
  skillPublicationTone,
} from '@/utils/skillPublication';
import type {
  HostedSkill,
  SkillPublicationUpdate,
  SkillVisibility,
} from '../../../src/types/hostedSkill';

type Draft = {
  global: boolean;
  groupIds: string[];
  visibility: SkillVisibility;
  sharedWithUsers: string[];
  sharedWithUserGroups: string[];
};

const sameStringSet = (a: string[], b: string[]) => {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
};

interface SkillPublicationFormProps {
  skill: HostedSkill;
  groups: Group[];
  groupsLoading: boolean;
  groupsError: string | null;
  globalRoute: boolean;
  isAdmin: boolean;
  currentUsername?: string;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSave: (publication: SkillPublicationUpdate) => Promise<boolean>;
}

export default function SkillPublicationForm({
  skill,
  groups,
  groupsLoading,
  groupsError,
  globalRoute,
  isAdmin,
  currentUsername,
  busy,
  error,
  onClose,
  onSave,
}: SkillPublicationFormProps) {
  const { t } = useTranslation();
  const mutableGroups = useMemo(
    () => (isAdmin ? groups : groups.filter((group) => group.owner === currentUsername)),
    [groups, isAdmin, currentUsername],
  );
  const mutableGroupIds = useMemo(
    () => new Set(mutableGroups.map((group) => group.id)),
    [mutableGroups],
  );
  const savedDraft: Draft = useMemo(
    () => ({
      global: skill.global,
      groupIds: skill.groupIds.filter((id) => mutableGroupIds.has(id)),
      visibility: skill.visibility ?? 'private',
      sharedWithUsers: skill.sharedWithUsers ?? [],
      sharedWithUserGroups: skill.sharedWithUserGroups ?? [],
    }),
    [skill, mutableGroupIds],
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const scope = draft ?? savedDraft;

  const [shareUsers, setShareUsers] = useState<string[]>([]);
  const [shareUserGroups, setShareUserGroups] = useState<string[]>([]);
  const [shareSearch, setShareSearch] = useState('');
  const [shareLoading, setShareLoading] = useState(false);
  const [shareError, setShareError] = useState(false);

  useEffect(() => {
    if (scope.visibility !== 'group') return;
    let cancelled = false;
    setShareLoading(true);
    setShareError(false);
    apiGet<{ success: boolean; data?: string[]; userGroups?: string[] }>(
      `/skills/${encodeURIComponent(skill.id)}/share-candidates`,
    )
      .then((result) => {
        if (cancelled) return;
        if (result.success && Array.isArray(result.data)) {
          setShareUsers(result.data);
          setShareUserGroups(result.userGroups || []);
        } else {
          setShareError(true);
        }
      })
      .catch(() => {
        if (!cancelled) setShareError(true);
      })
      .finally(() => {
        if (!cancelled) setShareLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [skill.id, scope.visibility]);

  const status = skillPublicationStatus(skill, groups);
  const effectiveGroupIds = [
    ...new Set([
      ...scope.groupIds,
      ...skill.groupIds.filter((id) => !mutableGroupIds.has(id)),
    ]),
  ];
  const next = skillPublicationStatus(
    { global: isAdmin ? scope.global : skill.global, groupIds: effectiveGroupIds, enabled: true },
    groups,
  );
  const scopeDirty =
    (isAdmin && scope.global !== savedDraft.global) ||
    !sameStringSet(scope.groupIds, savedDraft.groupIds);
  const accessDirty =
    scope.visibility !== savedDraft.visibility ||
    (scope.visibility === 'group' &&
      (!sameStringSet(scope.sharedWithUsers, savedDraft.sharedWithUsers) ||
        !sameStringSet(scope.sharedWithUserGroups, savedDraft.sharedWithUserGroups)));
  const dirty = scopeDirty || accessDirty;
  const disabled = busy || groupsLoading || !!groupsError;

  const savedIds = new Set(savedDraft.groupIds);
  const currentIds = new Set(scope.groupIds);
  const changeLabel = (selected: boolean, saved: boolean) =>
    selected === saved ? null : t(selected ? 'skills.targetAdded' : 'skills.targetRemoved');
  const added =
    scope.groupIds.filter((id) => !savedIds.has(id)).length +
    Number(isAdmin && scope.global && !savedDraft.global);
  const removed =
    savedDraft.groupIds.filter((id) => !currentIds.has(id)).length +
    Number(isAdmin && !scope.global && savedDraft.global);

  const selectedUsers = new Set(scope.sharedWithUsers);
  const candidates = [...new Set([...shareUsers, ...scope.sharedWithUsers])]
    .sort()
    .filter((username) => username.toLowerCase().includes(shareSearch.toLowerCase()));
  const allCandidatesSelected =
    candidates.length > 0 && candidates.every((username) => selectedUsers.has(username));
  const noCandidatesSelected =
    candidates.length === 0 || candidates.every((username) => !selectedUsers.has(username));

  const patchDraft = (patch: Partial<Draft>) => setDraft({ ...scope, ...patch });

  const toggleSharedUser = (username: string) => {
    const nextSelected = new Set(scope.sharedWithUsers);
    if (nextSelected.has(username)) nextSelected.delete(username);
    else nextSelected.add(username);
    patchDraft({ sharedWithUsers: Array.from(nextSelected) });
  };

  const save = async (enabled: boolean, destination: Draft, preserveEnabled = false) => {
    const payload = buildSkillPublicationUpdate({
      skill,
      destination,
      mutableGroupIds,
      isAdmin,
      enabled,
      preserveEnabled,
    });
    if (await onSave(payload)) {
      setDraft(null);
    }
  };

  const handleClose = () => {
    setDraft(null);
    onClose();
  };

  return (
    <form
      className="min-w-0 space-y-5 text-sm"
      aria-labelledby="skill-publication-title"
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && dirty) {
          const nextEnabled = scopeDirty ? skill.enabled || !status.configured : skill.enabled;
          void save(nextEnabled, scope, !scopeDirty);
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hub-line-2)] pb-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-base font-semibold" id="skill-publication-title">
            {t('skills.publication')}
          </h2>
          <span
            className={`hub-status ${groupsLoading ? 'muted' : skillPublicationTone(status.label)}`}
            role="status"
          >
            <span className="hub-dot" aria-hidden="true" />
            {groupsLoading
              ? t('app.loading')
              : t(status.label, {
                  count: status.label === 'skills.paused' ? status.configured : status.available,
                })}
          </span>
        </div>
        <button
          type="button"
          className="hub-icon-btn"
          aria-label={t('common.close')}
          disabled={busy}
          onClick={handleClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <fieldset disabled={disabled} className="min-w-0 space-y-3">
        <legend className="hub-sect">{t('server.visibility')}</legend>
        <div>
          <label htmlFor="skill-visibility" className="sr-only">
            {t('server.visibility')}
          </label>
          <select
            id="skill-visibility"
            className="hub-input w-full"
            value={scope.visibility}
            onChange={(event) =>
              patchDraft({ visibility: event.target.value as SkillVisibility })
            }
          >
            <option value="private">{t('server.visibilityPrivate')}</option>
            <option value="group">{t('server.visibilityGroup')}</option>
            <option value="public">{t('server.visibilityPublic')}</option>
          </select>
          <p className="hub-sub mt-1">{t('skills.visibilityDescription')}</p>
        </div>

        {scope.visibility === 'group' && (
          <div className="rounded border border-[var(--hub-line)] p-3">
            <UserGroupSelection
              options={shareUserGroups}
              selected={scope.sharedWithUserGroups}
              disabled={disabled || shareLoading || shareError}
              onChange={(sharedWithUserGroups) => patchDraft({ sharedWithUserGroups })}
            />
            <div className="text-sm font-medium text-[var(--hub-ink-2)]">
              {t('server.shareWithUsers')}
            </div>
            <p className="mt-1 mb-3 text-xs text-[var(--hub-ink-3)]">
              {t('skills.shareWithUsersDescription')}
            </p>
            {shareLoading && (
              <p className="text-sm text-[var(--hub-ink-3)]">
                {t('server.shareCandidatesLoading')}
              </p>
            )}
            {shareError && (
              <p role="alert" className="text-sm text-[var(--hub-err)]">
                {t('server.shareCandidatesError')}
              </p>
            )}
            {!shareLoading && !shareError && candidates.length === 0 && (
              <p className="text-sm text-[var(--hub-ink-3)]">
                {shareSearch ? t('server.noMatchingShareUsers') : t('server.noShareCandidates')}
              </p>
            )}
            {candidates.length > 0 && (
              <>
                <div className="mb-3 space-y-2">
                  <label
                    htmlFor="skill-share-search"
                    className="block text-xs font-medium text-[var(--hub-ink-2)]"
                  >
                    {t('server.shareUserSearchLabel')}
                  </label>
                  <input
                    id="skill-share-search"
                    type="search"
                    value={shareSearch}
                    onChange={(event) => setShareSearch(event.target.value)}
                    placeholder={t('server.shareUserSearchPlaceholder')}
                    className="hub-input w-full text-sm"
                  />
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        patchDraft({
                          sharedWithUsers: [...new Set([...scope.sharedWithUsers, ...candidates])],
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
                        patchDraft({
                          sharedWithUsers: scope.sharedWithUsers.filter(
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
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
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
          </div>
        )}
      </fieldset>

      <fieldset disabled={disabled} className="min-w-0 space-y-2">
        <legend className="hub-sect">{t('skills.publishTo')}</legend>
        {!status.configured && !scopeDirty && (isAdmin || mutableGroups.length > 0) && (
          <p className="hub-sub">{t('skills.selectEndpointHint')}</p>
        )}
        <div className="divide-y divide-[var(--hub-line-2)] overflow-hidden rounded-lg border border-[var(--hub-line)] [&_input]:accent-[var(--hub-ink-2)]">
          {isAdmin && (
            <label
              className={`flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2.5 transition-colors hover:bg-[var(--hub-bg-2)] ${
                scope.global ? 'bg-[var(--hub-bg-2)]/60' : ''
              }`}
            >
              <input
                type="checkbox"
                name="global"
                checked={scope.global}
                onChange={(event) => patchDraft({ global: event.target.checked })}
              />
              <span className="min-w-0 grow">
                <span className="block font-medium">{t('skills.global')}</span>
                <code className="hub-sub">
                  {globalRoute ? '/mcp' : `/mcp/${getSmartRoutingPath()}`}
                </code>
                {scope.global !== savedDraft.global && (
                  <span className="hub-sub block">
                    {changeLabel(scope.global, savedDraft.global)}
                  </span>
                )}
              </span>
              <span className="flex max-w-[55%] shrink-0 flex-col items-end gap-1 text-right">
                <span className="hub-tag whitespace-normal!">{t(skillDeliveryLabels.native)}</span>
                {!globalRoute && <span className="hub-sub">{t('skills.globalRouteDisabled')}</span>}
              </span>
            </label>
          )}
          {!isAdmin && mutableGroups.length === 0 && (
            <p className="hub-sub px-3 py-2.5">{t('skills.noMutableGroups')}</p>
          )}
          {mutableGroups.map((group) => (
            <label
              key={group.id}
              className={`flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2.5 transition-colors hover:bg-[var(--hub-bg-2)] ${
                currentIds.has(group.id) ? 'bg-[var(--hub-bg-2)]/60' : ''
              }`}
            >
              <input
                type="checkbox"
                name="group"
                value={group.id}
                checked={currentIds.has(group.id)}
                onChange={(event) =>
                  patchDraft({
                    groupIds: event.target.checked
                      ? [...scope.groupIds, group.id]
                      : scope.groupIds.filter((id) => id !== group.id),
                  })
                }
              />
              <span className="min-w-0 grow break-words">
                <span className="block font-medium">{group.name}</span>
                <code className="hub-sub">/mcp/{group.name}</code>
                {currentIds.has(group.id) !== savedIds.has(group.id) && (
                  <span className="hub-sub block">
                    {changeLabel(currentIds.has(group.id), savedIds.has(group.id))}
                  </span>
                )}
              </span>
              <span className="flex max-w-[55%] shrink-0 flex-col items-end gap-1 text-right">
                <span className="hub-tag whitespace-normal!">
                  {t(skillDeliveryLabels[group.skillsDelivery ?? 'native'])}
                </span>
                {group.visibility && (
                  <span className="hub-sub">
                    {t(
                      `server.visibility${group.visibility === 'group' ? 'Group' : group.visibility === 'public' ? 'Public' : 'Private'}Short`,
                    )}
                  </span>
                )}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {groupsError && (
        <p role="alert" className="text-[var(--hub-err)]">
          {groupsError}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[var(--hub-err)]">
          {error}
        </p>
      )}
      {scopeDirty && (
        <p
          className="rounded-lg border border-[var(--hub-line)] bg-[var(--hub-bg-2)] px-3 py-2 text-xs text-[var(--hub-ink-2)]"
          aria-live="polite"
        >
          {t('skills.scopeChanges', { added, removed })}{' '}
          {!next.configured
            ? t('skills.unpublishOnSave')
            : !skill.enabled && status.configured
              ? t('skills.pauseRetained')
              : t('skills.endpointsOnSave', { count: next.available })}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hub-line-2)] pt-3">
        <div>
          {!dirty && status.configured > 0 && (
            <button
              type="button"
              className="hub-btn"
              disabled={disabled || (!skill.enabled && !status.available)}
              onClick={() => void save(!skill.enabled, savedDraft)}
            >
              {t(skill.enabled ? 'skills.pausePublication' : 'skills.resumePublication')}
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="hub-btn" disabled={busy} onClick={handleClose}>
            {t(dirty ? 'common.cancel' : 'common.close')}
          </button>
          <button type="submit" className="hub-btn primary" disabled={disabled || !dirty}>
            {busy
              ? t('common.submitting')
              : !scopeDirty && accessDirty
                ? t('common.save')
                : t(status.configured ? 'skills.saveScope' : 'skills.publishSkill')}
          </button>
        </div>
      </div>
    </form>
  );
}
