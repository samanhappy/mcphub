import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ArrowUpRight } from 'lucide-react';
import type { HostedSkill } from '../../../src/types/hostedSkill';

interface GroupSkillSelectionProps {
  groupId?: string;
  skills?: HostedSkill[];
  failed: boolean;
  selection: Record<string, boolean>;
  onChange: (id: string, checked: boolean) => void;
}

export default function GroupSkillSelection({
  groupId,
  skills,
  failed,
  selection,
  onChange,
}: GroupSkillSelectionProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const matches = skills?.filter(
    ({ name, description }) =>
      name.toLowerCase().includes(search) || description.toLowerCase().includes(search),
  );
  const isLinked = (skill: HostedSkill) =>
    groupId !== undefined && skill.groupIds.includes(groupId);
  const isSelected = (skill: HostedSkill) => selection[skill.id] ?? isLinked(skill);
  const ordered = matches
    ? [...matches].sort(
        (a, b) => Number(isLinked(b)) - Number(isLinked(a)) || a.name.localeCompare(b.name),
      )
    : [];

  if (!skills?.length) {
    return (
      <p role="status" className="hub-sub">
        {t(failed ? 'skills.requestFailed' : skills ? 'skills.empty' : 'app.loading')}
      </p>
    );
  }

  return (
    <section aria-label={t('groups.skillSelection')} className="space-y-4">
      <p className="hub-sub">{t('groups.skillSelectionHelp')}</p>
      <input
        type="search"
        aria-label={t('skills.searchInstalled')}
        className="hub-input w-full"
        placeholder={t('skills.searchInstalled')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="overflow-hidden rounded-lg border border-[var(--hub-line)]">
        {ordered.length ? (
          <ul className="divide-y divide-[var(--hub-line-2)]">
            {ordered.map((skill) => {
              const status = skill.enabled
                ? null
                : t(
                    isSelected(skill) || skill.global || skill.groupIds.length
                      ? 'skills.notDiscoverablePaused'
                      : 'skills.unpublished',
                  );
              return (
                <li
                  key={skill.id}
                  className="flex items-start gap-2 px-3 py-2.5 hover:bg-[var(--hub-bg-2)]"
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-3">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={isSelected(skill)}
                      onChange={(event) => onChange(skill.id, event.target.checked)}
                    />
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      <span className="flex flex-wrap items-center gap-2 font-medium">
                        <span>{skill.name}</span>
                        {status && <span className="hub-tag">{status}</span>}
                      </span>
                      {skill.description && (
                        <span className="hub-sub block">{skill.description}</span>
                      )}
                    </span>
                  </label>
                  <Link
                    to={`/skills?skill=${skill.id}`}
                    className="hub-sub mt-0.5 inline-flex shrink-0 items-center rounded p-1 hover:text-[var(--hub-ink)]"
                    aria-label={`${t('skills.title')} · ${skill.name}${status ? ` · ${status}` : ''}`}
                  >
                    <ArrowUpRight size={14} aria-hidden="true" />
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <p role="status" className="hub-sub px-3 py-2.5">
            {t('skills.noResults')}
          </p>
        )}
      </div>
    </section>
  );
}
