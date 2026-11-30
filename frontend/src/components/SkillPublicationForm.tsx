import { useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Group } from '@/types';
import { getSmartRoutingPath } from '@/utils/runtime';
import { skillDeliveryLabels, skillPublicationStatus } from '@/utils/skillPublication';
import type { HostedSkill, SkillPublication } from '../../../src/types/hostedSkill';

type Scope = Pick<SkillPublication, 'global' | 'groupIds'>;

interface SkillPublicationFormProps {
  skill: HostedSkill;
  groups: Group[];
  groupsLoading: boolean;
  groupsError: string | null;
  globalRoute: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSave: (publication: SkillPublication) => Promise<boolean>;
}

export default function SkillPublicationForm({
  skill,
  groups,
  groupsLoading,
  groupsError,
  globalRoute,
  busy,
  error,
  onClose,
  onSave,
}: SkillPublicationFormProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Scope | null>(null);
  const scope = draft ?? skill;
  const status = skillPublicationStatus(skill, groups);
  const next = skillPublicationStatus({ ...scope, enabled: true }, groups);
  const dirty =
    scope.global !== skill.global ||
    scope.groupIds.length !== skill.groupIds.length ||
    scope.groupIds.some((id) => !skill.groupIds.includes(id));
  const disabled = busy || groupsLoading || !!groupsError;
  const savedIds = new Set(skill.groupIds);
  const currentIds = new Set(scope.groupIds);
  const changeLabel = (selected: boolean, saved: boolean) =>
    selected === saved ? null : t(selected ? 'skills.targetAdded' : 'skills.targetRemoved');
  const added =
    scope.groupIds.filter((id) => !savedIds.has(id)).length + Number(scope.global && !skill.global);
  const removed =
    skill.groupIds.filter((id) => !currentIds.has(id)).length +
    Number(!scope.global && skill.global);
  const save = async (enabled: boolean, destination: Scope) => {
    const groupIds = destination.groupIds.filter((id) => groups.some((group) => group.id === id));
    if (
      await onSave({
        enabled: enabled && (destination.global || groupIds.length > 0),
        global: destination.global,
        groupIds,
      })
    ) {
      setDraft(null);
    }
  };

  return (
    <form
      className="min-w-0 space-y-4 text-sm"
      aria-labelledby="skill-publication-title"
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && dirty) void save(skill.enabled || !status.configured, scope);
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold" id="skill-publication-title">
          {t('skills.publication')}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`hub-status ${status.available > 0 && skill.enabled ? 'ok' : 'muted'}`}
            role="status"
          >
            {groupsLoading
              ? t('app.loading')
              : t(status.label, {
                  count: status.label === 'skills.paused' ? status.configured : status.available,
                })}
          </span>
          <button
            type="button"
            className="hub-icon-btn"
            aria-label={t('common.close')}
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
      <fieldset disabled={disabled} className="min-w-0">
        <legend className="hub-sect">{t('skills.publishTo')}</legend>
        <div className="divide-y divide-[var(--hub-line-2)] [&_input]:accent-[var(--hub-ink-2)]">
          <label className="flex min-h-11 cursor-pointer items-center gap-3 py-2">
            <input
              type="checkbox"
              name="global"
              checked={scope.global}
              onChange={(event) =>
                setDraft({ global: event.target.checked, groupIds: scope.groupIds })
              }
            />
            <span className="min-w-0 grow">
              <span className="block font-medium">{t('skills.global')}</span>
              <code className="hub-sub">
                {globalRoute ? '/mcp' : `/mcp/${getSmartRoutingPath()}`}
              </code>
              {scope.global !== skill.global && (
                <span className="hub-sub block">{changeLabel(scope.global, skill.global)}</span>
              )}
            </span>
            <span className="flex max-w-[55%] shrink-0 flex-col items-end gap-1 text-right">
              <span className="hub-tag whitespace-normal!">{t(skillDeliveryLabels.native)}</span>
              {!globalRoute && <span className="hub-sub">{t('skills.globalRouteDisabled')}</span>}
            </span>
          </label>
          {groups.map((group) => (
            <label key={group.id} className="flex min-h-11 cursor-pointer items-center gap-3 py-2">
              <input
                type="checkbox"
                name="group"
                value={group.id}
                checked={currentIds.has(group.id)}
                onChange={(event) =>
                  setDraft({
                    global: scope.global,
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
      {dirty && (
        <p className="hub-sub" aria-live="polite">
          {t('skills.scopeChanges', { added, removed })}{' '}
          {!next.configured
            ? t('skills.unpublishOnSave')
            : !skill.enabled && status.configured
              ? t('skills.pauseRetained')
              : t('skills.endpointsOnSave', { count: next.available })}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {dirty && (
          <button type="button" className="hub-btn" disabled={busy} onClick={() => setDraft(null)}>
            {t('common.cancel')}
          </button>
        )}
        {!dirty && status.configured > 0 && (
          <button
            type="button"
            className="hub-btn"
            disabled={disabled || (!skill.enabled && !status.available)}
            onClick={() => void save(!skill.enabled, skill)}
          >
            {t(skill.enabled ? 'skills.pausePublication' : 'skills.resumePublication')}
          </button>
        )}
        <button type="submit" className="hub-btn primary" disabled={disabled || !dirty}>
          {busy
            ? t('common.submitting')
            : t(status.configured ? 'skills.saveScope' : 'skills.publishSkill')}
        </button>
      </div>
    </form>
  );
}
