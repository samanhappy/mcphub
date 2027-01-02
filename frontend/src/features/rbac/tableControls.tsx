import React from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import Pagination from '../../components/ui/Pagination';

export type SortDirection = 'asc' | 'desc';

interface SortableThProps {
  label: string;
  field: string;
  activeField: string;
  direction: SortDirection;
  onSort: (field: string) => void;
  className?: string;
}

export const SortableTh: React.FC<SortableThProps> = ({
  label,
  field,
  activeField,
  direction,
  onSort,
  className = 'px-4 py-2.5 font-medium',
}) => {
  const active = activeField === field;
  const Icon = active ? (direction === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <th
      scope="col"
      aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={className}
    >
      <button
        type="button"
        onClick={() => onSort(field)}
        className="inline-flex items-center gap-1 uppercase hover:text-[var(--hub-ink)]"
      >
        {label}
        <Icon size={12} aria-hidden="true" className={active ? '' : 'opacity-40'} />
      </button>
    </th>
  );
};

export const totalPages = (total: number, pageSize: number): number =>
  Math.max(1, Math.ceil(total / pageSize));

/**
 * Clamp a 1-based page into the range the current list actually has, so a page
 * left over from a longer list cannot render an empty table with no way back.
 */
export const clampPage = (page: number, total: number, pageSize: number): number =>
  Math.min(Math.max(1, page), totalPages(total, pageSize));

interface TableFooterProps {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
}

export const TableFooter: React.FC<TableFooterProps> = ({
  page,
  pageSize,
  total,
  onPageChange,
}) => {
  const { t } = useTranslation();
  if (total === 0) return null;
  const currentPage = clampPage(page, total, pageSize);
  const from = (currentPage - 1) * pageSize + 1;
  const to = Math.min(total, currentPage * pageSize);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--hub-line)] px-4 py-3 text-xs text-[var(--hub-ink-3)]">
      <span>{t('eeRbac.table.range', { from, to, total })}</span>
      <Pagination
        currentPage={currentPage}
        totalPages={totalPages(total, pageSize)}
        onPageChange={onPageChange}
        className="my-0"
      />
    </div>
  );
};

export const paginate = <T,>(items: readonly T[], page: number, pageSize: number): T[] => {
  const currentPage = clampPage(page, items.length, pageSize);
  return items.slice((currentPage - 1) * pageSize, currentPage * pageSize);
};
