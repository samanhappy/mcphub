import { useEffect, useState } from 'react';
import { History, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ApiResponse } from '@/types';
import { apiGet, apiPost } from '@/utils/fetchInterceptor';
import { createLatestRequest, formatRevisionDate, revisionActorLabel } from '@/utils/skillRevision';
import type { HostedSkill, SkillRevision } from '../../../src/types/hostedSkill';

interface SkillRevisionHistoryProps {
  skill: HostedSkill;
  onClose: () => void;
  onRestored: (skill: HostedSkill) => void;
  /** Called when the Skill changed meanwhile, so the page can load its latest version. */
  onConflict: () => void;
  onView: (revision: number) => void;
}

export default function SkillRevisionHistory({
  skill,
  onClose,
  onRestored,
  onConflict,
  onView,
}: SkillRevisionHistoryProps) {
  const { t, i18n } = useTranslation();
  const [revisions, setRevisions] = useState<SkillRevision[]>();
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [loads] = useState(createLatestRequest);

  // Reload whenever the live content changes, including after a restore or re-import. A list
  // requested for an earlier version is dropped, however late its response arrives.
  useEffect(() => {
    const isLatest = loads.start();
    setLoadError('');
    void apiGet<ApiResponse<SkillRevision[]>>(`/skills/${skill.id}/revisions`).then((response) => {
      if (!isLatest()) return;
      if (response.success && response.data) setRevisions(response.data);
      else setLoadError(response.message || t('skills.requestFailed'));
    });
    return loads.cancel;
  }, [loads, skill.id, skill.version, t]);

  const restore = async (revision: number) => {
    setBusy(true);
    setError('');
    try {
      const response = await apiPost<
        ApiResponse<HostedSkill> & { code?: string; currentVersion?: string }
      >(`/skills/${skill.id}/revisions/${revision}/restore`, { expectedVersion: skill.version });
      if (response.success && response.data) {
        setPending(undefined);
        onRestored(response.data);
        return;
      }
      if (response.code === 'SKILL_VERSION_CONFLICT') {
        // Load the latest version so the list is current and a retry is checked against it.
        setPending(undefined);
        setError(t('skills.revisionConflict'));
        onConflict();
        return;
      }
      setError(response.message || t('skills.requestFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-w-0 space-y-4 text-sm" aria-busy={busy || !revisions}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-semibold" id="skill-history-title">
          <History size={16} aria-hidden="true" />
          {t('skills.historyTitle')}
        </h2>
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
      <p className="hub-sub">{t('skills.historyHelp')}</p>
      {(error || loadError) && (
        <p className="text-[var(--hub-err)]" role="alert">
          {error || loadError}
        </p>
      )}
      {!revisions && !loadError && (
        <p className="hub-sub" role="status">
          {t('app.loading')}
        </p>
      )}
      {revisions && (
        <ol className="space-y-2">
          {revisions.map((entry) => {
            const date = formatRevisionDate(entry.createdAt, i18n.language);
            return (
              <li key={entry.revision} className="hub-border-t space-y-2 pt-2">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">
                        {t('skills.revisionLabel', { revision: entry.revision })}
                      </span>
                      {entry.current && (
                        <span className="hub-status ok">{t('skills.revisionCurrent')}</span>
                      )}
                      {entry.restoredFrom !== undefined && (
                        <span className="hub-tag">
                          {t('skills.revisionRestoredFrom', { revision: entry.restoredFrom })}
                        </span>
                      )}
                    </div>
                    <div className="hub-sub flex flex-wrap items-center gap-x-2 [overflow-wrap:anywhere]">
                      {date && <time dateTime={entry.createdAt}>{date}</time>}
                      <span>{revisionActorLabel(t, entry.actor)}</span>
                      <span>{t('skills.files', { count: entry.fileCount })}</span>
                      <code className="hub-tag">{entry.version.slice(0, 12)}</code>
                    </div>
                  </div>
                  {!entry.current && pending !== entry.revision && (
                    <div className="flex shrink-0 gap-2">
                      <button
                        type="button"
                        className="hub-btn"
                        disabled={busy}
                        onClick={() => onView(entry.revision)}
                      >
                        {t('skills.revisionView')}
                      </button>
                      <button
                        type="button"
                        className="hub-btn"
                        disabled={busy}
                        onClick={() => setPending(entry.revision)}
                      >
                        {t('skills.revisionRestore')}
                      </button>
                    </div>
                  )}
                </div>
                {!entry.current && pending === entry.revision && (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <span className="hub-sub mr-auto">
                      {t('skills.revisionRestoreConfirm', { revision: entry.revision })}
                    </span>
                    <button
                      type="button"
                      className="hub-btn"
                      disabled={busy}
                      onClick={() => setPending(undefined)}
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      type="button"
                      className="hub-btn primary"
                      disabled={busy}
                      onClick={() => void restore(entry.revision)}
                    >
                      {t('skills.revisionRestore')}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {revisions?.length === 1 && <p className="hub-sub">{t('skills.historyEmpty')}</p>}
    </div>
  );
}
