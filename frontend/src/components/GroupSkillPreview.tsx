import { useTranslation } from 'react-i18next';
import type { GroupSkillSource } from '../../../src/types/hostedSkill';
import type { GroupSkillPreviewState } from '../hooks/useGroupSkillPreview';

interface GroupSkillPreviewProps extends GroupSkillPreviewState {
  id: string;
  serverLabel: (serverName: string) => string;
  onRetry: () => void;
}

/** Read-only list of the Skills a group serves, with the source of each one. */
const GroupSkillPreview = ({
  id,
  preview,
  failed,
  serverLabel,
  onRetry,
}: GroupSkillPreviewProps) => {
  const { t } = useTranslation();
  const labels = (servers: string[]) => servers.map(serverLabel).join(', ');
  const sections: [string, GroupSkillSource[]][] = [
    ['groups.hostedSkills', preview?.skills.filter((skill) => !skill.server) ?? []],
    ['groups.upstreamSkills', preview?.skills.filter((skill) => skill.server) ?? []],
  ];

  return (
    <div
      id={id}
      data-skill-preview
      className="space-y-2 px-4 py-3 text-xs text-[var(--hub-ink-3)]"
      style={{ borderTop: '1px solid var(--hub-line-2)' }}
      aria-live="polite"
    >
      <div>{t('groups.skillPreviewHint')}</div>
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
          {!preview.skills.length && <div>{t('groups.noSkillsServed')}</div>}
          {sections.map(
            ([title, skills]) =>
              !!skills.length && (
                <section key={title} className="space-y-1.5">
                  <h4 className="font-semibold text-[var(--hub-ink-2)]">
                    {t(title)} · {skills.length}
                  </h4>
                  <ul className="space-y-1.5">
                    {skills.map(({ uri, name, description, server, alsoProvidedBy }) => (
                      <li key={uri} className="hub-card px-3 py-2">
                        <div className="flex items-start justify-between gap-2">
                          <span className="hub-mono min-w-0 wrap-anywhere text-[12.5px] font-medium text-[var(--hub-ink)]">
                            {name}
                          </span>
                          {server && (
                            <span
                              className="hub-tag accent shrink-0"
                              style={{ maxWidth: '50%' }}
                              title={server}
                            >
                              {serverLabel(server)}
                            </span>
                          )}
                        </div>
                        {description && (
                          <div className="mt-0.5 wrap-anywhere text-[var(--hub-ink-2)]">
                            {description}
                          </div>
                        )}
                        <div className="hub-mono mt-0.5 truncate text-[11px]" title={uri}>
                          {uri}
                        </div>
                        {server && alsoProvidedBy && (
                          <div className="mt-1 wrap-anywhere">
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
            <div className="wrap-anywhere text-[var(--hub-ink-2)]">
              {t('groups.skillServersUnavailable', { servers: labels(preview.unavailableServers) })}
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default GroupSkillPreview;
