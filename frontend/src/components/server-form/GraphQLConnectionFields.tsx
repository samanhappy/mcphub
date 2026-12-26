import React from 'react';
import { useTranslation } from 'react-i18next';
import type { EnvVar, GraphQLToolStats, ServerFormData } from '@/types';
import { OPENAPI_STATS_WARN_TOKENS, formatBytes, formatTokens } from '../../utils/contextCost';
import {
  FieldLabel,
  FORM_CONTROL_CLASS,
  FORM_TEXTAREA_CLASS,
  KeyValueListEditor,
} from './FormPrimitives';

type GraphQLOperationForm = NonNullable<NonNullable<ServerFormData['graphql']>['operations']>[number];

interface GraphQLConnectionFieldsProps {
  formData: ServerFormData;
  setFormData: React.Dispatch<React.SetStateAction<ServerFormData>>;
  canUseLocalFiles: boolean;
  headerVars: EnvVar[];
  onAddHeaderVar: () => void;
  onHeaderVarChange: (
    index: number,
    field: 'key' | 'value' | 'visible',
    value: string | boolean,
  ) => void;
  onRemoveHeaderVar: (index: number) => void;
  graphQLSourcePresent: boolean;
  graphQLStats: GraphQLToolStats | null;
  graphQLStatsLoading: boolean;
  graphQLStatsUnavailable: boolean;
  isEdit: boolean;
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

const setOperation = (
  setFormData: React.Dispatch<React.SetStateAction<ServerFormData>>,
  index: number,
  patch: Partial<GraphQLOperationForm>,
) =>
  setFormData((prev) => {
    const operations = [...(prev.graphql?.operations ?? [])];
    operations[index] = { ...operations[index], ...patch };
    return { ...prev, graphql: { ...prev.graphql, operations } };
  });

const SourceModeToggle: React.FC<{
  name: string;
  value: 'inline' | 'path';
  onChange: (value: 'inline' | 'path') => void;
  pathDisabled?: boolean;
}> = ({ name, value, onChange, pathDisabled }) => {
  const { t } = useTranslation();
  return (
    <div
      role="radiogroup"
      aria-label={t('server.graphql.inputMode')}
      className="inline-flex p-0.5 rounded-lg"
      style={{ border: '1px solid var(--hub-line)', background: 'var(--hub-bg-2)' }}
    >
      {(
        [
          ['inline', t('server.graphql.inputModeInline')],
          ['path', t('server.graphql.inputModePath')],
        ] as const
      ).map(([modeValue, label]) => {
        const active = value === modeValue;
        const disabled = pathDisabled && modeValue === 'path';
        return (
          <label
            key={modeValue}
            htmlFor={`${name}-${modeValue}`}
            className={`px-3 py-1 rounded-[6px] text-xs font-medium transition-colors ${
              disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
            }`}
            style={{
              background: active ? 'var(--hub-surface)' : 'transparent',
              color: active ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
              border: active ? '1px solid var(--hub-line)' : '1px solid transparent',
            }}
          >
            <input
              type="radio"
              id={`${name}-${modeValue}`}
              name={name}
              value={modeValue}
              checked={active}
              disabled={disabled}
              onChange={() => onChange(modeValue)}
              className="sr-only"
            />
            {label}
          </label>
        );
      })}
    </div>
  );
};

export const GraphQLConnectionFields: React.FC<GraphQLConnectionFieldsProps> = ({
  formData,
  setFormData,
  canUseLocalFiles,
  headerVars,
  onAddHeaderVar,
  onHeaderVarChange,
  onRemoveHeaderVar,
  graphQLSourcePresent,
  graphQLStats,
  graphQLStatsLoading,
  graphQLStatsUnavailable,
  isEdit,
  onFieldMutated,
}) => {
  const { t } = useTranslation();
  const graphql = formData.graphql;
  const operations = graphql?.operations ?? [];
  const schemaMode = graphql?.schemaInputMode === 'path' ? 'path' : 'inline';
  // The root bounds every file-backed source, so an operation that reads from a
  // file needs it even when the schema itself is inline.
  const usesFileSource =
    schemaMode === 'path' || operations.some((operation) => operation.inputMode === 'path');

  return (
    <>
      <div>
        <FieldLabel htmlFor="graphql-endpoint" required>
          {t('server.graphql.endpoint')}
        </FieldLabel>
        <input
          type="url"
          name="graphql-endpoint"
          id="graphql-endpoint"
          value={graphql?.endpoint || ''}
          onChange={(e) => {
            onFieldMutated();
            setGraphQL(setFormData, { endpoint: e.target.value });
          }}
          className={`${FORM_CONTROL_CLASS} hub-mono`}
          placeholder="https://api.example.com/graphql"
          required
          aria-required="true"
        />
      </div>

      <div>
        <FieldLabel>{t('server.graphql.inputMode')}</FieldLabel>
        <SourceModeToggle
          name="graphql-schema-mode"
          value={schemaMode}
          pathDisabled={!canUseLocalFiles}
          onChange={(mode) => {
            onFieldMutated();
            setGraphQL(setFormData, { schemaInputMode: mode });
          }}
        />
        {!canUseLocalFiles && (
          <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">
            {t('server.graphql.localFilesRequireAdmin')}
          </p>
        )}
      </div>

      {usesFileSource && (
        <div>
          <FieldLabel htmlFor="graphql-root" required>
            {t('server.graphql.root')}
          </FieldLabel>
          <input
            type="text"
            name="graphql-root"
            id="graphql-root"
            value={graphql?.root || ''}
            onChange={(e) => {
              onFieldMutated();
              setGraphQL(setFormData, { root: e.target.value });
            }}
            className={`${FORM_CONTROL_CLASS} hub-mono`}
            placeholder="/srv/graphql"
            required
            aria-required="true"
          />
          <p className="text-xs text-[var(--hub-ink-3)] mt-1">{t('server.graphql.rootHelp')}</p>
        </div>
      )}

      {schemaMode === 'path' ? (
        <div>
          <FieldLabel htmlFor="graphql-schema-path" required>
            {t('server.graphql.schemaPath')}
          </FieldLabel>
          <input
            type="text"
            name="graphql-schema-path"
            id="graphql-schema-path"
            value={graphql?.schemaPath || ''}
            onChange={(e) => {
              onFieldMutated();
              setGraphQL(setFormData, { schemaPath: e.target.value });
            }}
            className={`${FORM_CONTROL_CLASS} hub-mono`}
            placeholder="schema.graphql"
            required
            aria-required="true"
          />
        </div>
      ) : (
        <div>
          <FieldLabel htmlFor="graphql-schema" required>
            {t('server.graphql.schema')}
          </FieldLabel>
          <textarea
            name="graphql-schema"
            id="graphql-schema"
            rows={9}
            value={graphql?.schema || ''}
            onChange={(e) => {
              onFieldMutated();
              setGraphQL(setFormData, { schema: e.target.value });
            }}
            className={`${FORM_TEXTAREA_CLASS} hub-mono text-xs`}
            placeholder={'type Query {\n  customer(id: ID!): Customer\n}'}
            required
            aria-required="true"
          />
          <p className="text-xs text-[var(--hub-ink-3)] mt-1">{t('server.graphql.schemaHelp')}</p>
        </div>
      )}

      <div>
        <div className="flex items-center justify-between gap-2">
          <span
            id="graphql-operations-label"
            className="text-[12.5px] font-medium text-[var(--hub-ink-2)]"
          >
            {t('server.graphql.operations')}
            <span className="ml-0.5 text-[var(--hub-err)]" aria-hidden="true">
              *
            </span>
          </span>
          <button
            type="button"
            id="graphql-operations"
            onClick={() => {
              onFieldMutated();
              setFormData((prev) => ({
                ...prev,
                graphql: {
                  ...prev.graphql,
                  operations: [
                    ...(prev.graphql?.operations ?? []),
                    { inputMode: 'inline', document: '' },
                  ],
                },
              }));
            }}
            className="text-xs font-medium text-[var(--hub-accent)] hover:underline"
          >
            {t('server.graphql.addOperation')}
          </button>
        </div>
        <p className="text-xs text-[var(--hub-ink-3)] mt-1">{t('server.graphql.operationsHelp')}</p>

        <div className="mt-2 space-y-3" role="group" aria-labelledby="graphql-operations-label">
          {operations.map((operation, index) => {
            const mode = operation.inputMode === 'path' ? 'path' : 'inline';
            return (
              <div
                key={index}
                className="rounded-lg border border-[var(--hub-line)] p-3 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--hub-ink-2)]">
                    {t('server.graphql.operationLabel', { index: index + 1 })}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      onFieldMutated();
                      setFormData((prev) => ({
                        ...prev,
                        graphql: {
                          ...prev.graphql,
                          operations: (prev.graphql?.operations ?? []).filter(
                            (_, i) => i !== index,
                          ),
                        },
                      }));
                    }}
                    className="text-xs text-[var(--hub-ink-3)] hover:text-red-600"
                    aria-label={t('server.graphql.removeOperation', { index: index + 1 })}
                  >
                    {t('server.graphql.removeOperation', { index: index + 1 })}
                  </button>
                </div>

                <SourceModeToggle
                  name={`graphql-operation-mode-${index}`}
                  value={mode}
                  pathDisabled={!canUseLocalFiles}
                  onChange={(next) => {
                    onFieldMutated();
                    // Switching mode drops the other source so an entry can
                    // never carry both, which the client rejects.
                    setOperation(
                      setFormData,
                      index,
                      next === 'path'
                        ? { inputMode: 'path', document: undefined }
                        : { inputMode: 'inline', path: undefined },
                    );
                  }}
                />

                {mode === 'path' ? (
                  <input
                    type="text"
                    id={`graphql-operation-${index}`}
                    aria-label={t('server.graphql.operationPath', { index: index + 1 })}
                    value={operation.path || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setOperation(setFormData, index, { path: e.target.value });
                    }}
                    className={`${FORM_CONTROL_CLASS} hub-mono`}
                    placeholder="ops/find_customer.graphql"
                  />
                ) : (
                  <textarea
                    id={`graphql-operation-${index}`}
                    aria-label={t('server.graphql.operationDocument', { index: index + 1 })}
                    rows={5}
                    value={operation.document || ''}
                    onChange={(e) => {
                      onFieldMutated();
                      setOperation(setFormData, index, { document: e.target.value });
                    }}
                    className={`${FORM_TEXTAREA_CLASS} hub-mono text-xs`}
                    placeholder={'query FindCustomer($id: ID!) {\n  customer(id: $id) { id name }\n}'}
                  />
                )}

                <input
                  type="text"
                  aria-label={t('server.graphql.operationDescription', { index: index + 1 })}
                  value={operation.description || ''}
                  onChange={(e) => {
                    onFieldMutated();
                    setOperation(setFormData, index, { description: e.target.value });
                  }}
                  className={FORM_CONTROL_CLASS}
                  placeholder={t('server.graphql.operationDescriptionPlaceholder')}
                />
              </div>
            );
          })}
        </div>
      </div>

      {!isEdit && graphQLSourcePresent && (
        <div
          className="rounded-lg border border-blue-200 bg-blue-50/70 p-3 text-xs dark:border-blue-900/70 dark:bg-blue-950/30"
          aria-live="polite"
        >
          {graphQLStatsLoading ? (
            <p className="text-blue-700 dark:text-blue-300">
              {t('server.graphql.statsMeasuring')}
            </p>
          ) : graphQLStats ? (
            <>
              <p className="font-medium text-blue-900 dark:text-blue-100">
                {t('server.graphql.statsSummary', {
                  toolCount: graphQLStats.toolCount,
                  bytes: formatBytes(graphQLStats.definitionsBytes),
                  tokens: formatTokens(graphQLStats.estimatedTokens),
                })}
              </p>
              {graphQLStats.estimatedTokens >= OPENAPI_STATS_WARN_TOKENS && (
                <p className="mt-1 text-amber-700 dark:text-amber-300">
                  {t('server.graphql.statsWarning')}
                </p>
              )}
              {graphQLStats.warnings.map((warning, index) => (
                <p key={index} className="mt-1 text-amber-700 dark:text-amber-300">
                  {warning}
                </p>
              ))}
            </>
          ) : graphQLStatsUnavailable ? (
            <p className="text-[var(--hub-ink-2)]">{t('server.graphql.statsUnavailable')}</p>
          ) : null}
        </div>
      )}

      <KeyValueListEditor
        label={t('server.headers')}
        addLabel={t('server.addHeader', 'Add header')}
        visibilityLabel={t('server.valueVisible')}
        savedValuePlaceholder={t('server.valueSaved')}
        visibleAfterSavePlaceholder={t('server.valueVisibleAfterSave')}
        items={headerVars}
        onAdd={() => {
          onFieldMutated();
          onAddHeaderVar();
        }}
        onChange={(index, field, value) => {
          onFieldMutated();
          onHeaderVarChange(index, field, value);
        }}
        onRemove={(index) => {
          onFieldMutated();
          onRemoveHeaderVar(index);
        }}
        keyPlaceholder="Authorization"
        valuePlaceholder="Bearer token..."
        getRemoveAriaLabel={(index) =>
          t('server.removeHeader', { index, defaultValue: `Remove header ${index}` })
        }
      />
    </>
  );
};
