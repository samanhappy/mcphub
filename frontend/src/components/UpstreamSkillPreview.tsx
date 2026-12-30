import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import SkillFileBrowser from '@/components/SkillFileBrowser';
import type { AccessibleSkillSource, SkillFile } from '../../../src/types/hostedSkill';

const skillRoot = (uri: string) => uri.slice(0, -'SKILL.md'.length);

/**
 * A read-only view of a Skill served by an upstream server. Nothing here imports or changes the
 * Skill: every file is read from the server that published it, through the Hub's own checks.
 */
export default function UpstreamSkillPreview({
  skill,
  onClose,
}: {
  skill: AccessibleSkillSource;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  // A dynamic manifest cannot name its files before the server lists a directory, so the manifest
  // itself is the only file that can be browsed.
  const files: SkillFile[] = skill.files?.length
    ? skill.files.map(({ path, size }) => ({
        path,
        uri: skillRoot(skill.uri) + path,
        digest: '',
        size,
      }))
    : [{ path: 'SKILL.md', uri: skill.uri, digest: '', size: 0 }];
  return (
    <dialog
      ref={dialog}
      aria-labelledby="upstream-skill-title"
      className="hub-card hub-card-pad fixed inset-0 m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-5xl overflow-auto text-[var(--hub-ink)] shadow-xl backdrop:bg-black/50"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) dialog.current?.close();
      }}
    >
      <header className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 id="upstream-skill-title" className="text-lg font-semibold [overflow-wrap:anywhere]">
            {skill.name}
          </h2>
          <p className="hub-sub [overflow-wrap:anywhere]">{skill.description}</p>
          <p className="hub-sub flex flex-wrap items-center gap-2">
            <span className="hub-tag">
              {t('skills.upstreamSource', { server: skill.server ?? '' })}
            </span>
            {skill.alsoProvidedBy?.length ? (
              <span>
                {t('skills.upstreamAlsoBy', { servers: skill.alsoProvidedBy.join(', ') })}
              </span>
            ) : null}
            <span>{t('skills.upstreamReadOnly')}</span>
          </p>
        </div>
        <button type="button" className="hub-btn" onClick={() => dialog.current?.close()}>
          {t('common.close')}
        </button>
      </header>
      {!skill.files?.length && <p className="hub-sub mb-3">{t('skills.upstreamDynamic')}</p>}
      <SkillFileBrowser
        skill={{ id: skill.uri, files, version: skill.uri }}
        revision={0}
        fileEndpoint="/skills/upstream/file"
        fileQuery={{ server: skill.server ?? '', skill: skill.uri }}
      />
    </dialog>
  );
}
