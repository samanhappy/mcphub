import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { IGroupServerConfig, Server } from '@/types';
import { applyVisibleSelection } from '@/utils/capabilitySelection';
import {
  activeSkillServer,
  isSkillBlocked,
  SKILL_LIST_LIMIT,
  type ServerSkillItem,
} from '@/utils/groupServerSkills';
import { CapabilitySelection } from './CapabilitySelection';

interface GroupServerSkillsProps {
  config: IGroupServerConfig;
  servers: Server[];
  /** The servers of the group, in group order. */
  configs: IGroupServerConfig[];
  items: ServerSkillItem[];
  /** Whether the delivery mode of the group serves upstream Skills. */
  served: boolean;
  onChange: (selection: string[] | 'all') => void;
  /** Selects a Skill and allows it in the resource selection. */
  onAllow: (uri: string) => void;
}

interface AllowSkillDialogProps {
  item: ServerSkillItem;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}

const AllowSkillDialog = ({ item, confirmLabel, onConfirm, onClose }: AllowSkillDialogProps) => {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby="allow-skill-title"
      aria-describedby="allow-skill-message"
      className="hub-card hub-card-pad fixed inset-0 m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-md overflow-auto text-[var(--hub-ink)] shadow-xl backdrop:bg-black/50"
      onCancel={(event) => {
        // React passes the event on to the group editor, which would close as well.
        event.stopPropagation();
        event.preventDefault();
        onClose();
      }}
    >
      <h3 id="allow-skill-title" className="mb-2 break-words text-base font-semibold">
        {t('groups.skillAllowTitle', { name: item.name })}
      </h3>
      <p id="allow-skill-message" className="text-sm text-[var(--hub-ink-2)]">
        {t('groups.skillAllowMessage')}
      </p>
      <p className="hub-mono mt-2 break-all text-xs text-[var(--hub-ink-3)]">{item.value}</p>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onClose} className="hub-btn" autoFocus>
          {t('common.cancel')}
        </button>
        <button type="button" onClick={onConfirm} className="hub-btn primary">
          {confirmLabel}
        </button>
      </div>
    </dialog>
  );
};

/** Chooses which upstream Skills of one member server a group serves. */
const GroupServerSkills = ({
  config,
  servers,
  configs,
  items,
  served,
  onChange,
  onAllow,
}: GroupServerSkillsProps) => {
  const { t } = useTranslation();
  const [pending, setPending] = useState<ServerSkillItem>();
  const selection = config.skills ?? 'all';
  const isSelected = (uri: string) => selection === 'all' || selection.includes(uri);
  const uris = items.map(({ value }) => value);
  const allSelected =
    selection === 'all' || (uris.length > 0 && uris.every((uri) => selection.includes(uri)));
  const label = t('groups.upstreamSkillSelection');

  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <span className="text-sm font-medium text-[var(--hub-ink-2)]">{label}</span>
        <div className="flex items-center gap-3">
          <span className="text-xs text-green-600 dark:text-green-400">
            {`(${t(allSelected ? 'groups.allUpstreamSkills' : 'groups.skillsSelected')} ${
              uris.filter(isSelected).length
            }/${items.length})`}
          </span>
          <button
            type="button"
            onClick={() => onChange(allSelected ? [] : 'all')}
            className="text-sm text-blue-600 dark:text-blue-400 transition-colors hover:text-blue-800 dark:hover:text-blue-300"
          >
            {t(allSelected ? 'groups.selectNone' : 'groups.selectAll')}
          </button>
        </div>
      </div>
      <p className="mb-3 text-xs text-[var(--hub-ink-3)]">
        {t('groups.upstreamSkillSelectionHint')}
      </p>
      {!served && (
        <p className="mb-3 text-xs text-amber-700 dark:text-amber-300">
          {t('groups.upstreamSkillsNotServed')}
        </p>
      )}
      {items.filter(({ listed }) => listed).length >= SKILL_LIST_LIMIT && (
        <p className="mb-3 text-xs text-amber-700 dark:text-amber-300">
          {t('groups.skillListLimit', { count: SKILL_LIST_LIMIT })}
        </p>
      )}
      <CapabilitySelection
        items={items}
        selection={selection}
        tools={false}
        label={label}
        onChange={onChange}
      >
        {(item) => {
          const { value: uri, name, description, listed } = item;
          const blocked = isSkillBlocked(config, uri);
          return (
            <div className="flex min-w-0 items-start gap-2 text-sm">
              <label className="flex min-w-0 flex-1 items-start gap-2">
                <input
                  type="checkbox"
                  checked={isSelected(uri)}
                  onChange={() =>
                    blocked && !isSelected(uri)
                      ? setPending(item)
                      : onChange(applyVisibleSelection(selection, uris, [uri], 'invert'))
                  }
                  className="mt-1 h-3 w-3 flex-shrink-0 rounded accent-[var(--hub-accent)]"
                />
                <span className="min-w-0 flex-1" title={description}>
                  {listed && (
                    <span className="block text-[var(--hub-ink-2)] break-words">{name}</span>
                  )}
                  <span className="hub-mono block break-all text-xs text-[var(--hub-ink-3)]">
                    {uri}
                  </span>
                </span>
              </label>
              <div className="flex flex-shrink-0 flex-col items-end">
                {!listed && (
                  <span
                    className="hub-status muted flex-shrink-0"
                    title={t('groups.skillNotListedHint')}
                  >
                    {t('groups.skillNotListed')}
                  </span>
                )}
                {blocked && (
                  <span
                    className="hub-status warn flex-shrink-0"
                    title={t('groups.skillBlockedByResourcesHint')}
                  >
                    {t('groups.skillBlockedByResources')}
                  </span>
                )}
                {blocked && isSelected(uri) && (
                  <button
                    type="button"
                    aria-label={t('groups.skillAllowTitle', { name })}
                    onClick={() => setPending(item)}
                    className="text-xs text-blue-600 dark:text-blue-400 transition-colors hover:text-blue-800 dark:hover:text-blue-300"
                  >
                    {t('groups.skillAllowButton')}
                  </button>
                )}
                {served && activeSkillServer(uri, servers, configs) === config.name && (
                  <span
                    className="hub-status ok flex-shrink-0"
                    title={t('groups.skillActiveSourceHint')}
                  >
                    {t('groups.skillActiveSource')}
                  </span>
                )}
              </div>
            </div>
          );
        }}
      </CapabilitySelection>
      {pending && (
        <AllowSkillDialog
          item={pending}
          confirmLabel={t(
            isSelected(pending.value) ? 'groups.skillAllow' : 'groups.skillAllowAndSelect',
          )}
          onConfirm={() => {
            onAllow(pending.value);
            setPending(undefined);
          }}
          onClose={() => setPending(undefined)}
        />
      )}
    </div>
  );
};

export default GroupServerSkills;
