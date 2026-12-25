import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ServerFormData } from '../../types';
import { Select } from '../ui/Select';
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
            <Select
              id="graphqlSecurityType"
              aria-label={t('server.graphql.security')}
              className="w-full"
              value={securityType}
              onChange={(nextValue) => {
                onFieldMutated();
                setGraphQL(setFormData, {
                  securityType: nextValue as NonNullable<
                    ServerFormData['graphql']
                  >['securityType'],
                });
              }}
              options={[
                { value: 'none', label: t('server.openapi.securityNone') },
                { value: 'apiKey', label: t('server.openapi.securityApiKey') },
                { value: 'http', label: t('server.openapi.securityHttp') },
                { value: 'oauth2', label: t('server.openapi.securityOAuth2') },
                { value: 'openIdConnect', label: t('server.openapi.securityOpenIdConnect') },
              ]}
            />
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
                    autoComplete="off"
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
                  <Select
                    id="graphql-apiKeyIn"
                    className="w-full"
                    value={graphql?.apiKeyIn || 'header'}
                    onChange={(nextValue) => {
                      onFieldMutated();
                      setGraphQL(setFormData, {
                        apiKeyIn: nextValue as 'header' | 'query' | 'cookie',
                      });
                    }}
                    options={[
                      { value: 'header', label: t('server.openapi.apiKeyInHeader') },
                      { value: 'query', label: t('server.openapi.apiKeyInQuery') },
                      { value: 'cookie', label: t('server.openapi.apiKeyInCookie') },
                    ]}
                  />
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
                  <Select
                    id="graphql-httpScheme"
                    className="w-full"
                    value={graphql?.httpScheme || 'bearer'}
                    onChange={(nextValue) => {
                      onFieldMutated();
                      setGraphQL(setFormData, {
                        httpScheme: nextValue as 'basic' | 'bearer' | 'digest',
                      });
                    }}
                    options={[
                      { value: 'basic', label: t('server.openapi.httpSchemeBasic') },
                      { value: 'bearer', label: t('server.openapi.httpSchemeBearer') },
                      { value: 'digest', label: t('server.openapi.httpSchemeDigest') },
                    ]}
                  />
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
                    autoComplete="off"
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
                    autoComplete="off"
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
                    autoComplete="off"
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
            autoComplete="off"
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
