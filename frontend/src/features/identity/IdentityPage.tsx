import React from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/contexts/AuthContext';
import { useCapabilities } from '@/hooks/useCapabilities';
import { canPerform } from '@/services/capabilityService';
import IdentityFederationPage from '../identityFederation/IdentityFederationPage';
import OidcGroupMappingPage from '../oidcGroupMapping/OidcGroupMappingPage';

type IdentityTab = 'federation' | 'group-mapping';

const IdentityPage: React.FC = () => {
  const { t } = useTranslation();
  const { auth } = useAuth();
  const { capabilities } = useCapabilities();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const isAdmin = Boolean(auth.user?.isAdmin);
  const canSeeFederation =
    isAdmin || canPerform('system.config.manage', capabilities ?? null);
  const canSeeGroupMapping =
    isAdmin || canPerform('user.manage', capabilities ?? null);

  const paramTab = searchParams.get('tab');
  const routeDefaultTab: IdentityTab = location.pathname.endsWith('/oidc-group-mapping')
    ? 'group-mapping'
    : 'federation';

  let activeTab: IdentityTab =
    paramTab === 'group-mapping' || paramTab === 'federation' ? paramTab : routeDefaultTab;

  if (activeTab === 'federation' && !canSeeFederation && canSeeGroupMapping) {
    activeTab = 'group-mapping';
  } else if (activeTab === 'group-mapping' && !canSeeGroupMapping && canSeeFederation) {
    activeTab = 'federation';
  }

  const selectTab = (tab: IdentityTab) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', tab);
    setSearchParams(next, { replace: true });
  };

  return (
    <div>
      <div className="mb-4">
        <h1 className="hub-h1">{t('eeIdentity.title')}</h1>
        <p className="hub-sub">{t('eeIdentity.subtitle')}</p>
      </div>

      {canSeeFederation && canSeeGroupMapping && (
        <div
          className="flex items-center gap-1 mb-6"
          style={{ borderBottom: '1px solid var(--hub-line)' }}
          role="tablist"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'federation'}
            className="px-3 py-2 text-sm font-medium transition-colors"
            style={{
              color: activeTab === 'federation' ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
              borderBottom:
                activeTab === 'federation'
                  ? '2px solid var(--hub-accent)'
                  : '2px solid transparent',
              marginBottom: -1,
            }}
            onClick={() => selectTab('federation')}
          >
            {t('eeIdentity.tabTokenExchange')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'group-mapping'}
            className="px-3 py-2 text-sm font-medium transition-colors"
            style={{
              color: activeTab === 'group-mapping' ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
              borderBottom:
                activeTab === 'group-mapping'
                  ? '2px solid var(--hub-accent)'
                  : '2px solid transparent',
              marginBottom: -1,
            }}
            onClick={() => selectTab('group-mapping')}
          >
            {t('eeIdentity.tabGroupMapping')}
          </button>
        </div>
      )}

      {activeTab === 'group-mapping' ? <OidcGroupMappingPage /> : <IdentityFederationPage />}
    </div>
  );
};

export default IdentityPage;
