import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from '@/components/ui/Select';
import {
  AnnotationFilter,
  applyVisibleSelection,
  classifyTool,
  filterCapabilities,
  RISK_GROUPS,
  SelectableCapability,
  SelectionAction,
} from '@/utils/capabilitySelection';

interface Props<T extends SelectableCapability> {
  items: T[];
  selection: string[] | 'all';
  tools: boolean;
  label: string;
  onChange: (selection: string[] | 'all') => void;
  children: (item: T) => React.ReactNode;
}

export const CapabilitySelection = <T extends SelectableCapability>({
  items,
  selection,
  tools,
  label,
  onChange,
  children,
}: Props<T>) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [annotation, setAnnotation] = useState<AnnotationFilter>('all');
  const [grouped, setGrouped] = useState(false);
  const visible = filterCapabilities(items, query, annotation);
  const selected = new Set(selection === 'all' ? items.map((item) => item.value) : selection);
  const apply = (target: T[], action: SelectionAction) =>
    onChange(
      applyVisibleSelection(
        selection,
        items.map((item) => item.value),
        target.map((item) => item.value),
        action,
      ),
    );
  const sections =
    tools && grouped
      ? RISK_GROUPS.map((risk) => ({
          risk,
          items: visible.filter((item) => classifyTool(item) === risk),
        }))
      : [{ risk: null, items: visible }];
  const buttonClass =
    'text-xs text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 disabled:opacity-40 disabled:cursor-not-allowed';

  return (
    <section aria-label={label}>
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <input
          type="search"
          aria-label={t('groups.bulkSearchLabel', { capability: label })}
          placeholder={t('groups.bulkSearch')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="hub-input min-w-0 flex-1 basis-48"
        />
        {tools && (
          <>
            <Select
              aria-label={t('groups.annotationFilter')}
              value={annotation}
              onChange={(nextValue) => setAnnotation(nextValue as AnnotationFilter)}
              size="sm"
              options={[
                { value: 'all', label: t('groups.allAnnotations') },
                ...(['readOnlyHint', 'destructiveHint', 'idempotentHint'] as const).map((hint) => ({
                  value: hint,
                  label: t(`groups.${hint}`),
                })),
              ]}
            />
            <button
              type="button"
              aria-pressed={grouped}
              onClick={() => setGrouped(!grouped)}
              className={buttonClass}
            >
              {t(grouped ? 'groups.flatList' : 'groups.riskGroups')}
            </button>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-2">
        <span className="text-xs text-[var(--hub-ink-3)]" role="status">
          {t('groups.visibleCount', { count: visible.length, total: items.length })}
        </span>
        {(['select', 'deselect', 'invert'] as const).map((action) => (
          <button
            key={action}
            type="button"
            disabled={!visible.length}
            onClick={() => apply(visible, action)}
            className={buttonClass}
          >
            {t(`groups.${action}Visible`)}
          </button>
        ))}
      </div>
      {tools && grouped && <p className="text-xs text-[var(--hub-ink-3)] mb-2">{t('groups.riskHint')}</p>}
      <div className="grid grid-cols-1 gap-2">
        {visible.length === 0 && (
          <p className="text-sm text-[var(--hub-ink-3)]">{t('groups.noMatchingItems')}</p>
        )}
        {sections
          .filter((section) => section.items.length > 0)
          .map((section) => {
            const count = section.items.filter((item) => selected.has(item.value)).length;
            return (
              <React.Fragment key={section.risk ?? 'flat'}>
                {section.risk && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hub-line)] py-1">
                    <span className="text-xs font-medium">
                      {t(`groups.risk_${section.risk}`)} ({count}/{section.items.length})
                    </span>
                    <button
                      type="button"
                      className={buttonClass}
                      onClick={() =>
                        apply(section.items, count === section.items.length ? 'deselect' : 'select')
                      }
                    >
                      {t(count === section.items.length ? 'groups.selectNone' : 'groups.selectAll')}
                    </button>
                  </div>
                )}
                {section.items.map((item) => (
                  <React.Fragment key={item.value}>{children(item)}</React.Fragment>
                ))}
              </React.Fragment>
            );
          })}
      </div>
    </section>
  );
};
