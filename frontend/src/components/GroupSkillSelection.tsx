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

  return (
    <section aria-labelledby="group-skill-selection">
      <h3 id="group-skill-selection" className="mb-1 text-sm font-semibold">
        {t('groups.skillSelection')}
      </h3>
      {skills?.length ? (
        <>
          <p className="hub-sub">{t('groups.skillSelectionHelp')}</p>
          <label className="mt-3 block">
            <span className="sr-only">{t('skills.searchInstalled')}</span>
            <input
              type="search"
              className="hub-input w-full"
              placeholder={t('skills.searchInstalled')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {ordered.length ? (
            <ul className="mt-2 divide-y divide-[var(--hub-line-2)]">
              {ordered.map((skill) => {
                const status = skill.enabled
                  ? null
                  : t(
                      isSelected(skill) || skill.global || skill.groupIds.length
                        ? 'skills.notDiscoverablePaused'
                        : 'skills.unpublished',
                    );
                return (
                  <li key={skill.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={isSelected(skill)}
                        onChange={(event) => onChange(skill.id, event.target.checked)}
                      />
                      <span className="min-w-0 flex-1 wrap-anywhere">
                        <span className="block font-medium">{skill.name}</span>
                        {skill.description && (
                          <span className="hub-sub block">{skill.description}</span>
                        )}
                      </span>
                    </label>
                    <Link
                      to={`/skills?skill=${skill.id}`}
                      className="hub-sub inline-flex items-center gap-1 rounded p-1"
                      aria-label={`${t('skills.title')} · ${skill.name}${status ? ` · ${status}` : ''}`}
                    >
                      {status}
                      <ArrowUpRight size={14} aria-hidden="true" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p role="status" className="hub-sub mt-3">
              {t('skills.noResults')}
            </p>
          )}
        </>
      ) : (
        <p role="status" className="hub-sub">
          {t(failed ? 'skills.requestFailed' : skills ? 'skills.empty' : 'app.loading')}
        </p>
      )}
    </section>
  );
}
