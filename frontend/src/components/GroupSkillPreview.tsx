import { useTranslation } from 'react-i18next';
import type { GroupSkillSource } from '../../../src/types/hostedSkill';
import type { GroupSkillPreviewState } from '../hooks/useGroupSkillPreview';

interface GroupSkillPreviewProps extends GroupSkillPreviewState {
  id: string;
  serverLabel: (serverName: string) => string;
  onRetry: () => void;
  hideHosted?: boolean;
  className?: string;
}

/** Read-only list of the Skills a group serves (hosted + upstream), with source attribution. */
const GroupSkillPreview = ({
  id,
  preview,
  failed,
  serverLabel,
  onRetry,
  hideHosted = false,
  className,
}: GroupSkillPreviewProps) => {
  const { t } = useTranslation();
  const labels = (servers: string[]) => servers.map(serverLabel).join(', ');
  const hostedSkills = preview?.skills.filter((skill) => !skill.server) ?? [];
  const upstreamSkills = preview?.skills.filter((skill) => skill.server) ?? [];
  const sections: [string, GroupSkillSource[]][] = hideHosted
    ? [['groups.upstreamSkills', upstreamSkills]]
    : [
        ['groups.hostedSkills', hostedSkills],
        ['groups.upstreamSkills', upstreamSkills],
      ];

  if (hideHosted && preview && !upstreamSkills.length && !preview.unavailableServers.length) {
    return null;
  }

  return (
    <div
      id={id}
      data-skill-preview
      className={`space-y-2.5 text-xs text-[var(--hub-ink-3)]${className ? ` ${className}` : ''}`}
      aria-live="polite"
    >
      {!hideHosted && <div className="text-[11px]">{t('groups.skillPreviewHint')}</div>}
      {failed ? (
        <div className="flex items-center gap-2">
          <span>{t('groups.skillPreviewFailed')}</span>
          <button type="button" className="hub-btn sm" onClick={onRetry}>
            {t('builtinPublication.retry')}
          </button>
        </div>
      ) : !preview ? (
        <div>{t('app.loading')}</div>
      ) : (
        <>
          {!hideHosted && !preview.skills.length && <div>{t('groups.noSkillsServed')}</div>}
          {sections.map(
            ([title, skills]) =>
              !!skills.length && (
                <section key={title} className="space-y-1">
                  <h4 className="text-[11px] font-medium text-[var(--hub-ink-2)]">
                    {t(title)} · {skills.length}
                  </h4>
                  <ul className="divide-y divide-[var(--hub-line-2)] rounded-md border border-[var(--hub-line)] bg-[var(--hub-bg-2)]/60">
                    {skills.map(({ uri, name, description, server, alsoProvidedBy }) => (
                      <li key={uri} className="px-2.5 py-2" title={uri}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="hub-mono min-w-0 truncate text-[12px] font-medium text-[var(--hub-ink)]">
                            {name}
                          </span>
                          {server && (
                            <span
                              className="hub-tag accent shrink-0"
                              style={{ maxWidth: '45%' }}
                              title={server}
                            >
                              {serverLabel(server)}
                            </span>
                          )}
                        </div>
                        {description && (
                          <div className="mt-0.5 line-clamp-2 text-[11.5px] text-[var(--hub-ink-2)]">
                            {description}
                          </div>
                        )}
                        {server && alsoProvidedBy && (
                          <div className="mt-1 text-[11px] wrap-anywhere">
                            {t('groups.skillAlsoProvidedBy', {
                              servers: labels(alsoProvidedBy),
                              server: serverLabel(server),
                            })}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              ),
          )}
          {!!preview.unavailableServers.length && (
            <div className="text-[11px] wrap-anywhere text-[var(--hub-ink-3)]">
              {t('groups.skillServersUnavailable', { servers: labels(preview.unavailableServers) })}
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default GroupSkillPreview;
