import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { GitCommitHorizontal, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { GitHubIcon } from '@/components/icons/GitHubIcon';
import { StatusDot } from '@/components/ui/StatusDot';
import { apiPost, type ApiResponse } from '@/utils/fetchInterceptor';
import type { SkillRepositoryScan, SkippedSkill } from '../../../src/types/hostedSkill.js';

export function SkillRepositoryPreview({ scan }: { scan: SkillRepositoryScan }) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState(
    () =>
      new Set(
        scan.skills.filter((item) => !item.conflict && !item.tooling).map((item) => item.path),
      ),
  );
  const root = t('skills.batch.root');
  const term = filter.trim().toLowerCase();
  const visible = [...scan.skills, ...scan.skipped].filter(
    (item) =>
      (item.path || root).toLowerCase().includes(term) ||
      ('name' in item && item.name.toLowerCase().includes(term)),
  );
  const available = visible
    .filter((item) => !('code' in item) && !item.conflict)
    .map((item) => item.path);
  const checked = available.filter((path) => selected.has(path)).length;
  const toggle = (paths: string[], include: boolean) => {
    const next = new Set(selected);
    for (const path of paths) {
      if (include) next.add(path);
      else next.delete(path);
    }
    setSelected(next);
  };

  const skipReason = ({ code, identical, keptPath, message }: SkippedSkill) => {
    const reason = code === 'duplicate_name' && identical ? 'duplicate_identical' : code;
    return t(`skills.batch.reasons.${reason}`, {
      defaultValue: message,
      keptPath: keptPath === '' ? root : keptPath,
    });
  };

  return (
    <>
      <div className="hub-bg-2 space-y-1 rounded-lg px-3 py-2 [overflow-wrap:anywhere]" dir="ltr">
        <strong className="font-semibold">
          {scan.repo}
          {scan.path && `/${scan.path}`} @ {scan.ref}
        </strong>
        <div className="hub-mono flex items-center gap-1 text-xs text-[var(--hub-ink-2)]">
          <GitCommitHorizontal size={16} className="shrink-0" aria-hidden="true" />
          <span>SHA {scan.commit}</span>
        </div>
      </div>
      {!scan.skills.length && !scan.skipped.length ? (
        <p role="status">{t('skills.batch.empty')}</p>
      ) : (
        <div className="hub-border hub-divider overflow-hidden rounded-lg">
          <div className="space-y-2 px-3 py-2.5">
            <label className="skill-search block">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                className="hub-input"
                aria-label={t('skills.batch.filter')}
                placeholder={t('skills.batch.filter')}
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-3 font-medium">
                <input
                  type="checkbox"
                  disabled={!available.length}
                  ref={(input) => {
                    if (input) input.indeterminate = checked > 0 && checked < available.length;
                  }}
                  checked={checked > 0 && checked === available.length}
                  onChange={(event) => toggle(available, event.target.checked)}
                />
                {t('skills.batch.selectAll')}
              </label>
              <span role="status" className="hub-num text-xs text-[var(--hub-ink-2)]">
                {t('skills.batch.selected', { count: selected.size })}
              </span>
            </div>
          </div>
          {!visible.length && (
            <p role="status" className="p-3">
              {t('skills.noResults')}
            </p>
          )}
          <ul className="hub-divider max-h-[min(43dvh,24rem)] overflow-y-auto">
            {visible.map((item) => {
              const skipped = 'code' in item;
              const disabled = skipped || item.conflict;
              return (
                <li key={item.path} className="px-3 py-2">
                  <label className="flex items-start gap-3">
                    <input
                      type="checkbox"
                      className="mt-1 shrink-0"
                      disabled={disabled}
                      checked={!disabled && selected.has(item.path)}
                      onChange={(event) => toggle([item.path], event.target.checked)}
                    />
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <span className="flex flex-wrap items-center gap-x-3">
                        {skipped ? (
                          <StatusDot kind="err" label={t('skills.batch.skipped')} />
                        ) : (
                          <>
                            <span className="font-medium">{item.name}</span>
                            {item.conflict && (
                              <StatusDot
                                className="max-w-full"
                                kind="warn"
                                label={t('skills.batch.conflict')}
                              />
                            )}
                            {item.tooling && (
                              <StatusDot
                                className="max-w-full"
                                kind="muted"
                                label={t('skills.batch.tooling')}
                              />
                            )}
                          </>
                        )}
                      </span>
                      <span
                        dir={item.path ? 'ltr' : undefined}
                        className="hub-mono block text-xs text-[var(--hub-ink-2)]"
                      >
                        {item.path || root}
                      </span>
                      <span className="block text-xs">
                        {skipped ? skipReason(item) : item.description}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}

export default function SkillBatchImportDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState<SkillRepositoryScan>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inaccessible = t('skills.batch.inaccessible');
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || preview || !url.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      const response = await apiPost<ApiResponse<SkillRepositoryScan>>(
        '/skills/import/repository/preview',
        { url: url.trim() },
      );
      if (response.success && response.data) setPreview(response.data);
      else setError(response.success ? '' : (response.message?.trim() ?? ''));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message.trim() : '');
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="skill-batch-title"
      aria-describedby="skill-batch-read-only"
      className={`hub-card fixed inset-0 m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] overflow-auto p-4 text-[var(--hub-ink)] shadow-xl backdrop:bg-black/50 sm:p-5 ${preview ? 'max-w-2xl' : 'max-w-lg'}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (busy || event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        const { clientX, clientY } = event;
        if (clientX < left || clientX > right || clientY < top || clientY > bottom) onClose();
      }}
    >
      <form onSubmit={submit} autoComplete="off" aria-busy={busy} className="space-y-4 text-[13px]">
        <header>
          <h2 id="skill-batch-title" className="hub-h1 flex items-center gap-2">
            <GitHubIcon width={22} height={22} className="shrink-0" aria-hidden="true" />
            {t('skills.batch.title')}
          </h2>
          <p id="skill-batch-read-only" className="hub-sub">
            {t('skills.batch.readOnly')}
          </p>
        </header>
        {preview ? (
          <SkillRepositoryPreview scan={preview} />
        ) : (
          <div className="space-y-1.5">
            <label className="block font-medium" htmlFor="skill-batch-url">
              {t('skills.batch.url')}
            </label>
            <input
              id="skill-batch-url"
              aria-describedby="skill-batch-example"
              autoFocus
              autoComplete="off"
              className="hub-input"
              inputMode="url"
              dir="ltr"
              placeholder="https://github.com/owner/repo"
              required
              readOnly={busy}
              value={url}
              onChange={(event) => {
                setUrl(event.target.value);
                setError(undefined);
              }}
            />
            <p
              id="skill-batch-example"
              className="text-xs text-[var(--hub-ink-2)] [overflow-wrap:anywhere]"
            >
              {t('skills.batch.example')}{' '}
              <code dir="ltr">https://github.com/samanhappy/skills</code>
            </p>
          </div>
        )}
        {error !== undefined && (
          <p role="alert" className="text-[var(--hub-err)] [overflow-wrap:anywhere]">
            {!error.includes(inaccessible) && inaccessible}
            {error && (
              <span dir="auto" className="block">
                {error}
              </span>
            )}
          </p>
        )}
        <footer className="flex flex-wrap justify-end gap-2">
          {preview && (
            <button
              type="button"
              className="hub-btn ghost me-auto"
              onClick={() => setPreview(undefined)}
            >
              {t('common.back')}
            </button>
          )}
          <button type="button" className="hub-btn" disabled={busy} onClick={onClose}>
            {t(preview ? 'common.close' : 'common.cancel')}
          </button>
          {!preview && (
            <button type="submit" className="hub-btn primary" disabled={busy || !url.trim()}>
              {busy ? t('app.loading') : t('skills.batch.preview')}
            </button>
          )}
        </footer>
      </form>
    </dialog>
  );
}
