import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Eye, EyeOff } from 'lucide-react';
import { getBasePath } from '../utils/runtime';
import ThemeSwitch from '@/components/ui/ThemeSwitch';
import LanguageSwitch from '@/components/ui/LanguageSwitch';
import BrandLogo from '@/components/ui/BrandLogo';
import type {
  OAuthCredentialContext,
  OAuthCredentialSlotContext,
  ResourceTarget,
} from '../types/runtime';

const resourceLabel = (
  t: (key: string, options?: Record<string, unknown>) => string,
  resource?: ResourceTarget,
): string => {
  if (!resource) return 'MCPHub';
  switch (resource.kind) {
    case 'all':
      return t('oauthServer.resourceAll');
    case 'smart':
      return resource.smartGroup
        ? t('oauthServer.resourceGroup', { name: resource.smartGroup })
        : t('oauthServer.resourceSmart');
    case 'server':
      return t('oauthServer.resourceServer', { name: resource.name ?? '' });
    case 'group':
      return t('oauthServer.resourceGroup', { name: resource.name ?? '' });
    case 'admin':
      return t('oauthServer.resourceAdmin');
    default:
      return resource.name || resource.raw;
  }
};

const CredentialField: React.FC<{
  id: string;
  name: string;
  slot: OAuthCredentialSlotContext;
  value: string;
  onChange: (value: string) => void;
}> = ({ id, name, slot, value, onChange }) => {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const hints: string[] = [];
  if (slot.prefix) {
    hints.push(t('oauthCredentials.prefixHint', { prefix: slot.prefix }));
  }
  if (slot.allowed?.length) {
    hints.push(t('oauthCredentials.allowedHint', { values: slot.allowed.join(', ') }));
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <label htmlFor={id} style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--hub-ink)' }}>
        {slot.label}
      </label>
      <div style={{ display: 'flex', gap: 8 }}>
        <input
          id={id}
          name={name}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="hub-input"
          style={{ flex: 1, minWidth: 0 }}
        />
        <button
          type="button"
          className="hub-btn"
          onClick={() => setVisible((current) => !current)}
          aria-label={visible ? t('oauthCredentials.hide') : t('oauthCredentials.show')}
          title={visible ? t('oauthCredentials.hide') : t('oauthCredentials.show')}
          style={{ flexShrink: 0, padding: '0 10px' }}
        >
          {visible ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
      </div>
      {hints.length > 0 ? (
        <div className="hub-sub" style={{ marginTop: 0, fontSize: 11.5 }}>
          {hints.join(' ')}
        </div>
      ) : null}
    </div>
  );
};

const OAuthCredentialStep: React.FC<{ context: OAuthCredentialContext }> = ({ context }) => {
  const { t } = useTranslation();
  const postUrl = `${getBasePath()}/oauth/credentials`;
  const [values, setValues] = useState<Record<string, string>>({});
  const resourceText = useMemo(() => resourceLabel(t, context.resource), [t, context.resource]);

  return (
    <div
      className="relative min-h-screen w-full overflow-hidden"
      style={{ background: 'var(--hub-bg)', color: 'var(--hub-ink)' }}
    >
      <div className="absolute top-3 end-4 z-20 flex items-center gap-1">
        <ThemeSwitch />
        <LanguageSwitch />
      </div>
      <div className="relative mx-auto flex min-h-screen w-full max-w-lg items-center justify-center px-6 py-8">
        <div className="w-full space-y-6">
          <div className="flex flex-col items-center gap-3">
            <BrandLogo variant="auth" />
            <div className="text-center">
              <h1
                style={{
                  fontSize: 20,
                  fontWeight: 600,
                  letterSpacing: '-0.02em',
                  color: 'var(--hub-ink)',
                }}
              >
                {t('oauthCredentials.title')}
              </h1>
              <p className="hub-sub" style={{ marginTop: 4 }}>
                {t('oauthCredentials.subtitle')}
              </p>
            </div>
          </div>

          <div className="hub-card" style={{ padding: '22px 22px 20px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 14 }}>
              <span className="hub-sect">{t('oauthCredentials.stepLabel')}</span>
              <span style={{ fontSize: 13, color: 'var(--hub-ink-2)' }}>
                <strong>{context.clientName}</strong> · {resourceText}
              </span>
              <span className="hub-sub" style={{ marginTop: 0, fontSize: 12 }}>
                {t('oauthCredentials.signedInAs', { username: context.username })}
              </span>
            </div>

            {context.error ? (
              <div
                role="alert"
                style={{
                  display: 'flex',
                  gap: 8,
                  alignItems: 'flex-start',
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: 'var(--hub-err-soft, rgba(220, 38, 38, 0.08))',
                  color: 'var(--hub-err, #b91c1c)',
                  fontSize: 12.5,
                  marginBottom: 14,
                }}
              >
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{context.error}</span>
              </div>
            ) : null}

            <form method="POST" action={postUrl} autoComplete="off">
              <input type="hidden" name="continuation" value={context.continuation} />
              <input type="hidden" name="csrf" value={context.csrfToken} />

              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {context.servers.map((server, serverIndex) => (
                  <fieldset
                    key={server.name}
                    style={{
                      border: '1px solid var(--hub-line)',
                      borderRadius: 10,
                      padding: '12px 14px 14px',
                      margin: 0,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    <legend
                      style={{
                        fontWeight: 600,
                        fontSize: 13,
                        padding: '0 4px',
                        color: 'var(--hub-ink)',
                      }}
                    >
                      {server.name}
                    </legend>
                    {server.partiallyConfigured ? (
                      <span className="hub-sub" style={{ marginTop: 0, fontSize: 11.5 }}>
                        {t('oauthCredentials.configuredHint')}
                      </span>
                    ) : null}
                    {server.slots.map((slot, slotIndex) => {
                      const id = `cred_${serverIndex}_${slotIndex}`;
                      return (
                        <CredentialField
                          key={slot.id}
                          id={id}
                          name={id}
                          slot={slot}
                          value={values[id] ?? ''}
                          onChange={(value) =>
                            setValues((current) => ({ ...current, [id]: value }))
                          }
                        />
                      );
                    })}
                  </fieldset>
                ))}
              </div>

              <p className="hub-sub" style={{ marginTop: 12, fontSize: 11.5 }}>
                {t('oauthCredentials.privacyNote', { clientName: context.clientName })}
              </p>
              {context.servers.length > 1 ? (
                <p className="hub-sub" style={{ marginTop: 4, fontSize: 11.5 }}>
                  {t('oauthCredentials.groupNote')}
                </p>
              ) : null}

              <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <button
                  type="submit"
                  name="action"
                  value="save"
                  className="hub-btn primary w-full justify-center"
                  style={{ height: 'auto', minHeight: 40, padding: '8px 12px' }}
                >
                  {t('oauthCredentials.saveAndContinue')}
                </button>
                <div style={{ display: 'flex', gap: 10 }}>
                  <button
                    type="submit"
                    name="action"
                    value="skip"
                    className="hub-btn"
                    style={{ flex: 1, justifyContent: 'center', minHeight: 36 }}
                  >
                    {t('oauthCredentials.skip')}
                  </button>
                  <button
                    type="submit"
                    name="action"
                    value="cancel"
                    className="hub-btn danger"
                    style={{ flex: 1, justifyContent: 'center', minHeight: 36 }}
                  >
                    {t('oauthCredentials.cancel')}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};

export default OAuthCredentialStep;
