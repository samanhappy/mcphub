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
}

/** Chooses which upstream Skills of one member server a group serves. */
const GroupServerSkills = ({
  config,
  servers,
  configs,
  items,
  served,
  onChange,
}: GroupServerSkillsProps) => {
  const { t } = useTranslation();
  const selection = config.skills ?? 'all';
  const isSelected = (uri: string) => selection === 'all' || selection.includes(uri);
  const uris = items.map(({ value }) => value);
  const label = t('groups.upstreamSkillSelection');

  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <span className="text-sm font-medium text-[var(--hub-ink-2)]">{label}</span>
        <div className="flex items-center gap-3">
          <span className="text-xs text-green-600">
            {`(${t(selection === 'all' ? 'groups.allUpstreamSkills' : 'groups.skillsSelected')} ${
              uris.filter(isSelected).length
            }/${items.length})`}
          </span>
          <button
            type="button"
            onClick={() => onChange(selection === 'all' ? [] : 'all')}
            className="text-sm text-blue-600 transition-colors hover:text-blue-800"
          >
            {t(selection === 'all' ? 'groups.selectNone' : 'groups.selectAll')}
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
        {({ value: uri, name, description, listed }) => (
          <label className="flex min-w-0 items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={isSelected(uri)}
              onChange={() => onChange(applyVisibleSelection(selection, uris, [uri], 'invert'))}
              className="mt-1 h-3 w-3 flex-shrink-0 rounded accent-[var(--hub-accent)]"
            />
            <span className="min-w-0 flex-1" title={description}>
              {listed && <span className="block text-[var(--hub-ink-2)] break-words">{name}</span>}
              <span className="hub-mono block break-all text-xs text-[var(--hub-ink-3)]">
                {uri}
              </span>
            </span>
            {!listed && (
              <span
                className="hub-status muted flex-shrink-0"
                title={t('groups.skillNotListedHint')}
              >
                {t('groups.skillNotListed')}
              </span>
            )}
            {isSkillBlocked(config, uri) && (
              <span
                className="hub-status warn flex-shrink-0"
                title={t('groups.skillBlockedByResourcesHint')}
              >
                {t('groups.skillBlockedByResources')}
              </span>
            )}
            {served && activeSkillServer(uri, servers, configs) === config.name && (
              <span
                className="hub-status ok flex-shrink-0"
                title={t('groups.skillActiveSourceHint')}
              >
                {t('groups.skillActiveSource')}
              </span>
            )}
          </label>
        )}
      </CapabilitySelection>
    </div>
  );
};

export default GroupServerSkills;
