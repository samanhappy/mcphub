import { useTranslation } from 'react-i18next';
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
      <label className="hub-sect mb-2 block" htmlFor="skillsDelivery">
        {t('groups.skillsDelivery')}
      </label>
      <select
        id="skillsDelivery"
        name="skillsDelivery"
        value={value}
        onChange={(event) => onChange(event.target.value as SkillsDeliveryMode)}
        aria-describedby="skillsDeliveryHelp"
        className="hub-input w-full"
      >
        {(['both', 'native', 'tools', 'off'] as const).map((mode) => (
          <option key={mode} value={mode}>
            {t(skillDeliveryLabels[mode])}
          </option>
        ))}
      </select>
      <p id="skillsDeliveryHelp" className="hub-sub mt-1">
        {value === 'off' && affectedSkills
          ? t('groups.skillsDeliveryImpact', { count: affectedSkills })
          : t(`${skillDeliveryLabels[value]}Help`)}
      </p>
    </div>
  );
}
