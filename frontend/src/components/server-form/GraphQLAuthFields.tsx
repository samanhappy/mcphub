import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ServerFormData } from '@/types';
import {
  FieldLabel,
  FORM_CONTROL_CLASS,
  PasswordInput,
  SectionCard,
} from './FormPrimitives';

interface GraphQLAuthFieldsProps {
  formData: ServerFormData;
  setFormData: React.Dispatch<React.SetStateAction<ServerFormData>>;
  onFieldMutated: () => void;
}

const setGraphQL = (
  setFormData: React.Dispatch<React.SetStateAction<ServerFormData>>,
  patch: Partial<NonNullable<ServerFormData['graphql']>>,
) =>
  setFormData((prev) => ({
    ...prev,
    graphql: { ...prev.graphql, ...patch },
  }));

export const GraphQLAuthFields: React.FC<GraphQLAuthFieldsProps> = ({
  formData,
  setFormData,
  onFieldMutated,
}) => {
  const { t } = useTranslation();
  const graphql = formData.graphql;
  const securityType = graphql?.securityType || 'none';

  return (
    <div className="space-y-4">
      <SectionCard title={t('server.graphql.security')}>
        <div className="space-y-3">
          <div>
            <select
              id="graphqlSecurityType"
              aria-label={t('server.graphql.security')}
              value={securityType}
              onChange={(e) => {
                onFieldMutated();
                setGraphQL(setFormData, {
                  securityType: e.target.value as NonNullable<
                    ServerFormData['graphql']
                  >['securityType'],
                });
              }}
              className={FORM_CONTROL_CLASS}
            >
              <option value="none">{t('server.openapi.securityNone')}</option>
              <option value="apiKey">{t('server.openapi.securityApiKey')}</option>
              <option value="http">{t('server.openapi.securityHttp')}</option>
              <option value="oauth2">{t('server.openapi.securityOAuth2')}</option>
              <option value="openIdConnect">{t('server.openapi.securityOpenIdConnect')}</option>
            </select>
          </div>

          {securityType === 'apiKey' && (
            <div
              className="rounded-lg p-3.5 space-y-3"
              style={{ border: '1px solid var(--hub-line)', background: 'var(--hub-bg-2)' }}
            >
              <h4 className="text-xs font-semibold text-[var(--hub-ink)]">
                {t('server.openapi.apiKeyConfig')}
              </h4>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <FieldLabel htmlFor="graphql-apiKeyName">
                    {t('server.openapi.apiKeyName')}
                  </FieldLabel>
                  <input
                    id="graphql-apiKeyName"
                    type="text"
                    value={graphql?.apiKeyName || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, { apiKeyName: e.target.value });
                    }}
                    className={FORM_CONTROL_CLASS}
                    placeholder="Authorization"
                  />
                </div>
                <div>
                  <FieldLabel htmlFor="graphql-apiKeyIn">
                    {t('server.openapi.apiKeyIn')}
                  </FieldLabel>
                  <select
                    id="graphql-apiKeyIn"
                    value={graphql?.apiKeyIn || 'header'}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, {
                        apiKeyIn: e.target.value as 'header' | 'query' | 'cookie',
                      });
                    }}
                    className={FORM_CONTROL_CLASS}
                  >
                    <option value="header">{t('server.openapi.apiKeyInHeader')}</option>
                    <option value="query">{t('server.openapi.apiKeyInQuery')}</option>
                    <option value="cookie">{t('server.openapi.apiKeyInCookie')}</option>
                  </select>
                </div>
                <div>
                  <FieldLabel htmlFor="graphql-apiKeyValue">
                    {t('server.openapi.apiKeyValue')}
                  </FieldLabel>
                  <PasswordInput
                    id="graphql-apiKeyValue"
                    value={graphql?.apiKeyValue || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, { apiKeyValue: e.target.value });
                    }}
                    placeholder="your-api-key"
                  />
                </div>
              </div>
            </div>
          )}

          {securityType === 'http' && (
            <div
              className="rounded-lg p-3.5 space-y-3"
              style={{ border: '1px solid var(--hub-line)', background: 'var(--hub-bg-2)' }}
            >
              <h4 className="text-xs font-semibold text-[var(--hub-ink)]">
                {t('server.openapi.httpAuthConfig')}
              </h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <FieldLabel htmlFor="graphql-httpScheme">
                    {t('server.openapi.httpScheme')}
                  </FieldLabel>
                  <select
                    id="graphql-httpScheme"
                    value={graphql?.httpScheme || 'bearer'}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, {
                        httpScheme: e.target.value as 'basic' | 'bearer' | 'digest',
                      });
                    }}
                    className={FORM_CONTROL_CLASS}
                  >
                    <option value="basic">{t('server.openapi.httpSchemeBasic')}</option>
                    <option value="bearer">{t('server.openapi.httpSchemeBearer')}</option>
                    <option value="digest">{t('server.openapi.httpSchemeDigest')}</option>
                  </select>
                </div>
                <div>
                  <FieldLabel htmlFor="graphql-httpCredentials">
                    {t('server.openapi.httpCredentials')}
                  </FieldLabel>
                  <PasswordInput
                    id="graphql-httpCredentials"
                    value={graphql?.httpCredentials || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, { httpCredentials: e.target.value });
                    }}
                    placeholder={graphql?.httpScheme === 'basic' ? 'user:password' : 'bearer-token'}
                  />
                  {graphql?.httpScheme === 'basic' && (
                    <p className="text-xs text-[var(--hub-ink-3)] mt-1">
                      {t('server.openapi.httpCredentialsBasicHint')}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          {securityType === 'oauth2' && (
            <div
              className="rounded-lg p-3.5 space-y-3"
              style={{ border: '1px solid var(--hub-line)', background: 'var(--hub-bg-2)' }}
            >
              <h4 className="text-xs font-semibold text-[var(--hub-ink)]">
                {t('server.openapi.oauth2Config')}
              </h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="md:col-span-2">
                  <FieldLabel htmlFor="graphql-oauth2TokenUrl">
                    {t('server.oauth.tokenEndpoint')}
                  </FieldLabel>
                  <input
                    id="graphql-oauth2TokenUrl"
                    type="url"
                    value={graphql?.oauth2TokenUrl || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, { oauth2TokenUrl: e.target.value });
                    }}
                    className={`${FORM_CONTROL_CLASS} hub-mono`}
                    placeholder="https://example.com/oauth/token"
                  />
                </div>
                <div>
                  <FieldLabel htmlFor="graphql-oauth2ClientId">
                    {t('server.oauth.clientId')}
                  </FieldLabel>
                  <input
                    id="graphql-oauth2ClientId"
                    type="text"
                    value={graphql?.oauth2ClientId || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, { oauth2ClientId: e.target.value });
                    }}
                    className={FORM_CONTROL_CLASS}
                  />
                </div>
                <div>
                  <FieldLabel htmlFor="graphql-oauth2ClientSecret">
                    {t('server.oauth.clientSecret')}
                  </FieldLabel>
                  <PasswordInput
                    id="graphql-oauth2ClientSecret"
                    value={graphql?.oauth2ClientSecret || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, { oauth2ClientSecret: e.target.value });
                    }}
                  />
                </div>
                <div className="md:col-span-2">
                  <FieldLabel htmlFor="graphql-oauth2Token">
                    {t('server.openapi.oauth2Token')}
                  </FieldLabel>
                  <PasswordInput
                    id="graphql-oauth2Token"
                    value={graphql?.oauth2Token || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, {
                        oauth2Token: e.target.value,
                        oauth2ExpiresAt: undefined,
                      });
                    }}
                    placeholder="access-token"
                  />
                </div>
              </div>
            </div>
          )}

          {securityType === 'openIdConnect' && (
            <div
              className="rounded-lg p-3.5 space-y-3"
              style={{ border: '1px solid var(--hub-line)', background: 'var(--hub-bg-2)' }}
            >
              <h4 className="text-xs font-semibold text-[var(--hub-ink)]">
                {t('server.openapi.openIdConnectConfig')}
              </h4>
              <div className="grid grid-cols-1 gap-3">
                <div>
                  <FieldLabel htmlFor="graphql-openIdConnectUrl">
                    {t('server.openapi.openIdConnectUrl')}
                  </FieldLabel>
                  <input
                    id="graphql-openIdConnectUrl"
                    type="url"
                    value={graphql?.openIdConnectUrl || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, { openIdConnectUrl: e.target.value });
                    }}
                    className={`${FORM_CONTROL_CLASS} hub-mono`}
                    placeholder="https://example.com/.well-known/openid_configuration"
                  />
                </div>
                <div>
                  <FieldLabel htmlFor="graphql-openIdConnectToken">
                    {t('server.openapi.openIdConnectToken')}
                  </FieldLabel>
                  <PasswordInput
                    id="graphql-openIdConnectToken"
                    value={graphql?.openIdConnectToken || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setGraphQL(setFormData, { openIdConnectToken: e.target.value });
                    }}
                    placeholder="id-token"
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </SectionCard>

      <SectionCard title={t('server.openapi.passthroughHeaders')}>
        <div>
          <input
            id="graphql-passthroughHeaders"
            aria-label={t('server.openapi.passthroughHeaders')}
            type="text"
            value={graphql?.passthroughHeaders || ''}
            onChange={(e) => {
              onFieldMutated();
              setGraphQL(setFormData, { passthroughHeaders: e.target.value });
            }}
            className={`${FORM_CONTROL_CLASS} hub-mono`}
            placeholder="Authorization, X-API-Key, X-Custom-Header"
          />
          <p className="text-xs text-[var(--hub-ink-3)] mt-1">
            {t('server.openapi.passthroughHeadersHelp')}
          </p>
        </div>
      </SectionCard>
    </div>
  );
};
