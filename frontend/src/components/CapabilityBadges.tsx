import React from 'react';
import { useTranslation } from 'react-i18next';
import { AppWindow, BookOpen, ListChecks, Radio } from 'lucide-react';
import type { MarketServerCapability } from '@/types';

interface CapabilityBadgesProps {
  capabilities?: readonly MarketServerCapability[] | null;
  apps?: boolean;
  skills?: boolean;
  events?: boolean;
  tasks?: boolean;
  showLabels?: boolean;
}

const CapabilityBadges: React.FC<CapabilityBadgesProps> = ({
  capabilities,
  apps,
  skills,
  events,
  tasks,
  showLabels = false,
}) => {
  const { t } = useTranslation();
  const hasApps = Boolean(apps || capabilities?.includes('apps'));
  const hasSkills = Boolean(skills || capabilities?.includes('skills'));
  const hasEvents = Boolean(events || capabilities?.includes('events'));

  if (!hasApps && !hasSkills && !hasEvents && !tasks) return null;

  return (
    <>
      {hasApps && (
        <span
          className="hub-tag inline-flex flex-shrink-0 items-center gap-1"
          style={showLabels ? undefined : { padding: '1px 5px' }}
          title={t('server.mcpApp')}
          role={showLabels ? undefined : 'img'}
          aria-label={showLabels ? undefined : t('server.mcpApp')}
        >
          <AppWindow size={12} strokeWidth={1.9} aria-hidden="true" />
          {showLabels && <span>{t('server.mcpAppLabel', 'MCP App')}</span>}
        </span>
      )}
      {hasSkills && (
        <span
          className="hub-tag inline-flex flex-shrink-0 items-center gap-1"
          style={showLabels ? undefined : { padding: '1px 5px' }}
          title={t('server.skillsCapabilityHint')}
          role={showLabels ? undefined : 'img'}
          aria-label={showLabels ? undefined : t('server.skillsCapability')}
        >
          <BookOpen size={12} strokeWidth={1.9} aria-hidden="true" />
          {showLabels && <span>{t('server.skillsCapability')}</span>}
        </span>
      )}
      {hasEvents && (
        <span
          className="hub-tag inline-flex flex-shrink-0 items-center gap-1"
          style={showLabels ? undefined : { padding: '1px 5px' }}
          title={t('server.eventsCapabilityHint')}
          role={showLabels ? undefined : 'img'}
          aria-label={showLabels ? undefined : t('server.eventsCapability')}
        >
          <Radio size={12} strokeWidth={1.9} aria-hidden="true" />
          {showLabels && <span>{t('server.eventsCapability')}</span>}
        </span>
      )}
      {tasks && (
        <span
          className="hub-tag inline-flex flex-shrink-0 items-center gap-1"
          style={showLabels ? undefined : { padding: '1px 5px' }}
          title={t('server.tasksCapabilityHint')}
          role={showLabels ? undefined : 'img'}
          aria-label={showLabels ? undefined : t('server.tasksCapability')}
        >
          <ListChecks size={12} strokeWidth={1.9} aria-hidden="true" />
          {showLabels && <span>{t('server.tasksCapability')}</span>}
        </span>
      )}
    </>
  );
};

export default CapabilityBadges;
