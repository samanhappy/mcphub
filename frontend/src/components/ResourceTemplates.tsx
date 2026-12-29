import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { useGroupData } from '../hooks/useGroupData';
import { Select } from './ui/Select';
import { apiGet, apiPost, type ApiResponse } from '../utils/fetchInterceptor';
import {
  parseResourceTemplate,
  TemplateInputError,
} from '../../../src/utils/resourceTemplateExpansion.js';
import type {
  DashboardResourceTemplate,
  ResourceContents,
} from '../../../src/types/resourceTemplate.js';

function TemplateForm({
  template,
  group,
}: {
  template: DashboardResourceTemplate;
  group?: string;
}) {
  const { t } = useTranslation();
  const { serverName, uriTemplate } = template;
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ApiResponse<{ contents: ResourceContents[] }> | null>(null);
  const parsed = useMemo(() => {
    try {
      return parseResourceTemplate(uriTemplate);
    } catch {
      return null;
    }
  }, [uriTemplate]);
  if (!parsed)
    return (
      <p role="alert" className="text-[var(--hub-danger)]">
        {t('resourceTemplates.invalid')}
      </p>
    );

  let uri = '';
  let problem = '';
  try {
    uri = parsed.expand(values);
  } catch (error) {
    problem =
      error instanceof TemplateInputError
        ? t('resourceTemplates.' + error.code, { name: error.variable })
        : t('resourceTemplates.invalid');
  }

  return (
    <form
      autoComplete="off"
      className="space-y-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!uri || busy) return;
        setBusy(true);
        setResult(null);
        try {
          setResult(
            await apiPost('/resource-templates/read', {
              serverName,
              uriTemplate,
              variables: values,
              group,
            }),
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      {parsed.variables.length > 0 && (
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
          {parsed.variables.map(({ name, required, explode }) => (
            <label key={name} className="min-w-0 space-y-1">
              <span className="block font-medium [overflow-wrap:anywhere]">
                {name}{' '}
                <span className="font-normal text-[var(--hub-ink-2)]">
                  {required ? '*' : t('server.optionalPlaceholder')}
                </span>
              </span>
              <input
                type="text"
                autoComplete="off"
                className="hub-input mono w-full"
                dir="ltr"
                required={required}
                disabled={busy}
                maxLength={4096}
                value={Object.prototype.hasOwnProperty.call(values, name) ? values[name] : ''}
                onChange={(event) => {
                  setValues({ ...values, [name]: event.target.value });
                  setResult(null);
                }}
              />
              {explode && (
                <span className="block text-xs text-[var(--hub-ink-2)]">
                  {t('resourceTemplates.explode')}
                </span>
              )}
            </label>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 basis-52">
          <div className="mb-1 text-[var(--hub-ink-2)]">{t('resourceTemplates.preview')}</div>
          <output className="block [overflow-wrap:anywhere]">
            {uri ? <code dir="ltr">{uri}</code> : problem}
          </output>
        </div>
        <button className="hub-btn primary" type="submit" disabled={!uri || busy}>
          {busy ? t('common.loading') : t('resourceTemplates.read')}
        </button>
      </div>
      {result &&
        (result.success && result.data ? (
          <div aria-live="polite" className="space-y-2">
            <div className="font-medium">{t('builtinResources.content')}</div>
            {result.data.contents.length === 0 && <p>{t('resourceTemplates.emptyContent')}</p>}
            {result.data.contents.map((item, index) => (
              <div key={index}>
                {(item.uri !== uri || item.blob !== undefined) && (
                  <div className="text-xs [overflow-wrap:anywhere]">
                    {item.uri} · {item.mimeType} {item.blob !== undefined && '(Base64)'}
                  </div>
                )}
                <pre
                  dir="auto"
                  className="hub-mono max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-[var(--hub-line)] bg-[var(--hub-surface)] p-3"
                >
                  {item.text ?? item.blob}
                </pre>
              </div>
            ))}
          </div>
        ) : (
          <p role="alert" className="text-[var(--hub-danger)]">
            {t(
              result.error === 'unavailable' || result.message === 'Forbidden'
                ? 'resourceTemplates.unavailable'
                : 'resourceTemplates.failed',
            )}
          </p>
        ))}
    </form>
  );
}

type ResourceTemplatesProps = {
  serverName: string;
  onCountChange: (count: number | null, group?: string) => void;
};

function TemplateList({
  serverName,
  group,
  onCountChange,
}: ResourceTemplatesProps & { group?: string }) {
  const { t } = useTranslation();
  const [templates, setTemplates] = useState<DashboardResourceTemplate[] | null>();
  const [selected, setSelected] = useState<number>();
  const reportCount = useEffectEvent(onCountChange);
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ serverName });
    if (group) query.set('group', group);
    void apiGet<ApiResponse<DashboardResourceTemplate[]>>('/resource-templates?' + query, {
      signal: controller.signal,
    }).then((response) => {
      if (controller.signal.aborted) return;
      const items = response.success && response.data ? response.data : null;
      setTemplates(items);
      reportCount(items?.length ?? null, group);
    });
    return () => controller.abort();
  }, [serverName, group]);

  if (!templates || !templates.length)
    return (
      <div role="status" className="py-8 text-center text-[var(--hub-ink-2)]">
        {templates === undefined
          ? t('common.loading')
          : templates === null
            ? t('resourceTemplates.listFailed')
            : t('resourceTemplates.empty')}
      </div>
    );
  return (
    <div className="divide-y divide-[var(--hub-line-2)]">
      {templates.map((template, index) => {
        const { name, title, description, mimeType, uriTemplate, annotations, _meta, icons } =
          template;
        const open = selected === index;
        return (
          <div key={index}>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setSelected(open ? undefined : index)}
              className="flex w-full gap-2 px-4 py-3 text-start hover:bg-[var(--hub-surface-hover)]"
            >
              <ChevronRight size={14} className={'mt-0.5 shrink-0 ' + (open ? 'rotate-90' : '')} />
              <span className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
                <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <strong className="font-medium">{title || name}</strong>
                  {title && title !== name && <span className="hub-mono text-xs">{name}</span>}
                  {mimeType && (
                    <span className="ms-auto text-xs text-[var(--hub-ink-2)]">{mimeType}</span>
                  )}
                </span>
                <code dir="ltr" className="block text-xs text-[var(--hub-ink-2)]">
                  {uriTemplate}
                </code>
                {description && (
                  <span className="block text-[var(--hub-ink-2)]">{description}</span>
                )}
              </span>
            </button>
            {open && (
              <div className="space-y-3 bg-[var(--hub-bg-2)] px-4 py-3 sm:ps-10">
                {(annotations || _meta || icons) && (
                  <details>
                    <summary className="cursor-pointer text-[var(--hub-ink-2)]">
                      {t('resourceTemplates.metadata')}
                    </summary>
                    <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {JSON.stringify({ annotations, _meta, icons }, null, 2)}
                    </pre>
                  </details>
                )}
                <TemplateForm template={template} group={group} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default function ResourceTemplates({ serverName, onCountChange }: ResourceTemplatesProps) {
  const { t } = useTranslation();
  const { groups } = useGroupData();
  const [group, setGroup] = useState('');
  const [revision, refresh] = useState(0);
  return (
    <div className="text-[13px]">
      <div className="mb-2 flex flex-wrap items-center justify-end gap-2">
        {groups.length > 0 && (
          <Select
            size="sm"
            aria-label={t('nav.groups')}
            value={group}
            onChange={(value) => {
              setGroup(value);
              onCountChange(null, value);
            }}
            className="max-w-full"
            options={[
              { value: '', label: t('resourceTemplates.global') },
              ...groups.map((item) => ({ value: item.name, label: item.name })),
            ]}
          />
        )}
        <button type="button" className="hub-btn sm" onClick={() => refresh(revision + 1)}>
          <RefreshCw size={12} />
          {t('common.refresh')}
        </button>
      </div>
      <TemplateList
        key={JSON.stringify([serverName, group, revision])}
        serverName={serverName}
        group={group || undefined}
        onCountChange={onCountChange}
      />
    </div>
  );
}
