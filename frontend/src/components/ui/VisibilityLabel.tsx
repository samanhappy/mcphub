import { useTranslation } from 'react-i18next';
import { getServerVisibilityDisplay } from '@/utils/serverVisibility';

export default function VisibilityLabel({
  visibility,
  className = 'text-xs text-[var(--hub-ink-3)]',
}: {
  visibility: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const { shortLabel, longLabel } = getServerVisibilityDisplay(t, visibility);
  return (
    <span className={className} title={longLabel}>
      {shortLabel}
    </span>
  );
}
