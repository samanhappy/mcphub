import { useTranslation } from 'react-i18next';
import { useGroupData } from '@/hooks/useGroupData';

export default function BuiltinPublicationFields({
  value,
  onChange,
}: {
  value: string[] | null;
  onChange: (value: string[] | null) => void;
}) {
  const { t } = useTranslation();
  const { groups, loading, error } = useGroupData({ refreshOnMount: true });
  const selected = groups.filter((group) => value?.includes(group.id)).map((group) => group.id);
  return (
    <fieldset className="space-y-2">
      <legend>{t('builtinPublication.title')}</legend>
      <p className="hub-sub">{t('builtinPublication.help')}</p>
      <label className="block">
        <input
          type="checkbox"
          checked={value === null}
          onChange={(event) => onChange(event.target.checked ? null : [])}
        />{' '}
        {t('builtinPublication.global')}
      </label>
      {value !== null &&
        groups.map((group) => (
          <label className="block" key={group.id}>
            <input
              type="checkbox"
              disabled={loading || !!error}
              checked={value.includes(group.id)}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...selected, group.id]
                    : selected.filter((id) => id !== group.id),
                )
              }
            />{' '}
            {group.name}
          </label>
        ))}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  );
}
