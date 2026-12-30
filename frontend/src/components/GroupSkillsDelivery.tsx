import { useTranslation } from 'react-i18next';
import { Select } from '@/components/ui/Select';
import { skillDeliveryLabels } from '@/utils/skillPublication';
import type { SkillsDeliveryMode } from '../../../src/types/hostedSkill';

interface GroupSkillsDeliveryProps {
  value: SkillsDeliveryMode;
  onChange: (value: SkillsDeliveryMode) => void;
  affectedSkills?: number;
}

export default function GroupSkillsDelivery({
  value,
  onChange,
  affectedSkills,
}: GroupSkillsDeliveryProps) {
  const { t } = useTranslation();
  return (
    <div>
      <label
        className="mb-1.5 block text-sm font-medium text-[var(--hub-ink-2)]"
        htmlFor="skillsDelivery"
      >
        {t('groups.skillsDelivery')}
      </label>
      <Select
        id="skillsDelivery"
        name="skillsDelivery"
        value={value}
        onChange={(nextValue) => onChange(nextValue as SkillsDeliveryMode)}
        aria-describedby="skillsDeliveryHelp"
        className="w-full"
        options={(['both', 'native', 'tools', 'off'] as const).map((mode) => ({
          value: mode,
          label: t(skillDeliveryLabels[mode]),
        }))}
      />
      <p id="skillsDeliveryHelp" className="hub-sub mt-1">
        {value === 'off' && affectedSkills
          ? t('groups.skillsDeliveryImpact', { count: affectedSkills })
          : t(`${skillDeliveryLabels[value]}Help`)}
      </p>
    </div>
  );
}
