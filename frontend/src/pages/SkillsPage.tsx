import VisibilityLabel from '@/components/ui/VisibilityLabel';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Compass,
  FileText,
  History,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import SkillFileBrowser from '@/components/SkillFileBrowser';
import UpstreamSkillPreview from '@/components/UpstreamSkillPreview';
import SkillPublicationForm from '@/components/SkillPublicationForm';
import SkillRevisionHistory from '@/components/SkillRevisionHistory';
import { Select } from '@/components/ui/Select';
import {
  skillPublicationFeedbackKey,
  skillPublicationStatus,
  skillPublicationTone,
} from '@/utils/skillPublication';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { Switch } from '@/components/ui/ToggleGroup';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/contexts/ToastContext';
import { useGroupData } from '@/hooks/useGroupData';
import { useRuntimeSettings, useSettingsActions } from '@/hooks/useSettingsData';
import type { ApiResponse } from '@/types';
import { apiDelete, apiGet, apiPost, apiPut, apiRequest } from '@/utils/fetchInterceptor';
import {
  compareRevisionFiles,
  createLatestRequest,
  formatRevisionDate,
  revisionActorLabel,
} from '@/utils/skillRevision';
import type {
  AccessibleSkillPreview,
  AccessibleSkillSource,
  HostedSkill,
  SkillPublicationUpdate,
  SkillRevision,
  SkillSearchResult,
} from '../../../src/types/hostedSkill';

const readBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

async function prepareUpload(files: File[]) {
  if (
    !files.length ||
    files.length > 512 ||
    files.reduce((sum, file) => sum + file.size, 0) > 16 * 1024 * 1024
  ) {
    return;
  }
  const directory = files[0].webkitRelativePath.split('/')[0];
  if (!directory || files.some((file) => !file.webkitRelativePath.startsWith(directory + '/'))) {
    return;
  }
  const entries = await Promise.all(
    files.map(async (file) => ({
      path: file.webkitRelativePath.slice(directory.length + 1),
      base64: await readBase64(file),
    })),
  );
  const body = new FormData();
  body.append(
    'directory',
    new Blob([JSON.stringify({ directory, files: entries })], {
      type: 'application/json',
    }),
    'skill.json',
  );
  return body;
}

type SkillImport = { catalogUrl?: string };
type SkillImportSource = HostedSkill['source']['type'] | 'archive';

function SkillImportDialog({
  target,
  onClose,
  onImported,
}: {
  target: SkillImport;
  onClose: () => void;
  onImported: (skill: HostedSkill) => void;
}) {
  const { t } = useTranslation();
  const { catalogUrl } = target;
  const [source, setSource] = useState<SkillImportSource>(catalogUrl ? 'skills-sh' : 'directory');
  const [url, setUrl] = useState(catalogUrl ?? '');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      let response: ApiResponse<HostedSkill>;
      if (source === 'directory') {
        const body = await prepareUpload(files);
        if (!body) {
          setError(t('skills.invalidDirectory'));
          return;
        }
        response = await apiRequest('/skills', { method: 'POST', body });
      } else if (source === 'archive') {
        const archive = files[0];
        if (!archive) {
          setError(t('skills.invalidArchive'));
          return;
        }
        const body = new FormData();
        body.append('archive', archive);
        response = await apiRequest('/skills', { method: 'POST', body });
      } else {
        response = await apiRequest('/skills', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: url.trim() }),
        });
      }
      if (response.success && response.data) onImported(response.data);
      else setError(response.message || t('skills.requestFailed'));
    } catch {
      setError(t('skills.requestFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="skill-import-title"
      className="hub-card hub-card-pad fixed inset-0 m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-auto text-[var(--hub-ink)] shadow-xl backdrop:bg-black/50"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (!busy && event.target === event.currentTarget) onClose();
      }}
    >
      <form onSubmit={submit} aria-busy={busy}>
        <h2 id="skill-import-title" className="hub-h1 mb-4!">
          {t('skills.import')}
        </h2>
        <p className="hub-sub mb-4">{t('skills.replaceHelp')}</p>
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          {!catalogUrl && (
            <label className="flex flex-col gap-1">
              <span className="hub-sect">{t('skills.source')}</span>
              <Select
                className="w-full"
                value={source}
                onChange={(nextValue) => {
                  setSource(nextValue as SkillImportSource);
                  setFiles([]);
                  setUrl('');
                  setError('');
                }}
                options={[
                  { value: 'directory', label: t('skills.directory') },
                  { value: 'archive', label: t('skills.archive') },
                  { value: 'github', label: 'GitHub' },
                  { value: 'skills-sh', label: 'skills.sh' },
                ]}
              />
            </label>
          )}
          {source === 'directory' ? (
            <label key="skill-directory" className="flex flex-col gap-1">
              <span className="hub-sect">{t('skills.directory')}</span>
              <input
                className="hub-input w-full min-w-0 cursor-pointer pl-0! file:mr-2.5 file:h-full file:cursor-pointer file:border-r file:border-[var(--hub-line)] file:bg-[var(--hub-bg-2)] file:px-2.5 file:font-medium file:text-[var(--hub-ink)]"
                ref={(input) => {
                  input?.setAttribute('webkitdirectory', '');
                  return () => input?.removeAttribute('webkitdirectory');
                }}
                type="file"
                multiple
                required
                onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
              />
            </label>
          ) : source === 'archive' ? (
            <label key="skill-archive" className="flex flex-col gap-1">
              <span className="hub-sect">{t('skills.archive')}</span>
              <input
                className="hub-input w-full min-w-0 cursor-pointer pl-0! file:mr-2.5 file:h-full file:cursor-pointer file:border-r file:border-[var(--hub-line)] file:bg-[var(--hub-bg-2)] file:px-2.5 file:font-medium file:text-[var(--hub-ink)]"
                type="file"
                accept=".zip,application/zip"
                required
                onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
              />
              <span className="hub-sub">{t('skills.archiveHelp')}</span>
            </label>
          ) : (
            <Fragment key="skill-remote">
              <label className="flex flex-col gap-1">
                <span className="hub-sect">
                  {source === 'github' ? t('skills.githubUrl') : t('skills.catalogUrl')}
                </span>
                <input
                  className="hub-input w-full"
                  type="url"
                  required
                  readOnly={!!catalogUrl}
                  value={url}
                  placeholder={
                    source === 'github'
                      ? 'https://github.com/owner/repo/tree/main/skill-name'
                      : 'https://skills.sh/owner/repo/skill-name'
                  }
                  onChange={(event) => setUrl(event.target.value)}
                />
              </label>
            </Fragment>
          )}
        </fieldset>
        {error && (
          <p className="mt-4 text-[13px] text-[var(--hub-err)]" role="alert">
            {error}
          </p>
        )}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button className="hub-btn" type="button" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="hub-btn primary" type="submit" disabled={busy}>
            {busy ? t('app.loading') : t('skills.import')}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function SkillProxySettings({ hidden }: { hidden: boolean }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { skillImportProxy, allowUserSkillImport, initialLoading: loading } = useRuntimeSettings();
  const { fetchSettings, updateAllowUserSkillImport, isSectionSaving } = useSettingsActions();
  const [proxyMode, setProxyMode] = useState('server');
  const [proxyAddress, setProxyAddress] = useState('');
  const [savingSkillProxy, setSavingSkillProxy] = useState(false);
  const savingAllowImport = isSectionSaving('allowUserSkillImport');
  useEffect(() => {
    const custom = skillImportProxy !== 'direct' && skillImportProxy !== 'server';
    setProxyMode(custom ? 'custom' : skillImportProxy);
    setProxyAddress(custom ? skillImportProxy : '');
  }, [skillImportProxy]);

  const saveSkillProxy = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingSkillProxy(true);
    try {
      const result = await apiPut('/system-config', {
        install: { skillImportProxy: proxyMode === 'custom' ? proxyAddress.trim() : proxyMode },
      });
      if (!result.success) throw new Error(result.message || result.error);
      await fetchSettings();
      showToast(t('settings.systemConfigUpdated'));
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('skills.proxySaveFailed'), 'error');
    } finally {
      setSavingSkillProxy(false);
    }
  };

  return (
    <section
      id="skills-panel-configuration"
      role="tabpanel"
      aria-labelledby="skills-tab-configuration"
      hidden={hidden}
      className="max-w-3xl space-y-4"
    >
      <div className="hub-card skill-toolbar">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h2 id="skills-allow-user-import-label" className="text-base font-semibold">
              {t('skills.allowUserImport')}
            </h2>
            <p id="skills-allow-user-import-desc" className="skill-description">
              {t('skills.allowUserImportHelp')}
            </p>
          </div>
          <Switch
            id="skills-allow-user-import"
            aria-labelledby="skills-allow-user-import-label"
            aria-describedby="skills-allow-user-import-desc"
            className="mt-0.5 shrink-0"
            checked={allowUserSkillImport}
            disabled={loading || savingAllowImport}
            onCheckedChange={(checked) => void updateAllowUserSkillImport(checked)}
          />
        </div>
      </div>

      <div className="hub-card skill-toolbar">
        <div className="mb-5 flex items-start gap-3">
          <span className="skill-emblem size-9">
            <Settings2 size={18} aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-base font-semibold">{t('skills.proxySettings')}</h2>
            <p className="skill-description">{t('skills.proxyHelp')}</p>
          </div>
        </div>
        <form onSubmit={saveSkillProxy} className="space-y-4">
          <fieldset disabled={loading || savingSkillProxy}>
            <legend className="hub-sect mb-2">{t('skills.proxyMode')}</legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {(['server', 'direct', 'custom'] as const).map((mode) => (
                <label key={mode} className="skill-proxy-option">
                  <input
                    type="radio"
                    name="skill-proxy"
                    value={mode}
                    checked={proxyMode === mode}
                    onChange={() => setProxyMode(mode)}
                  />
                  {t(`skills.proxy${{ server: 'Server', direct: 'Direct', custom: 'Custom' }[mode]}`)}
                </label>
              ))}
            </div>
          </fieldset>
          {proxyMode === 'custom' && (
            <label className="block text-sm">
              {t('skills.proxyAddress')}
              <input
                className="hub-input mt-1 block w-full"
                type="text"
                spellCheck={false}
                autoComplete="off"
                value={proxyAddress}
                onChange={(event) => setProxyAddress(event.target.value)}
                placeholder="http://proxy.example.com:8080"
                maxLength={2048}
                disabled={loading || savingSkillProxy}
                required
              />
            </label>
          )}
          <button type="submit" className="hub-btn primary" disabled={loading || savingSkillProxy}>
            {t('common.save')}
          </button>
        </form>
      </div>
    </section>
  );
}

type RevisionView = SkillRevision &
  Pick<HostedSkill, 'description' | 'files'> & { skillId: string };

const tabs = ['installed', 'discover', 'configuration'] as const;
const tabIcons = { installed: BookOpen, discover: Compass, configuration: Settings2 };

function SkillManager() {
  const { auth } = useAuth();
  const isAdmin = auth.user?.isAdmin === true;
  const currentUsername = auth.user?.username;
  const [searchParams] = useSearchParams();
  const id = searchParams.get('skill');
  const navigate = useNavigate();
  const [revision, setRevision] = useState(0);
  const { t, i18n } = useTranslation();
  const { routingConfig, allowUserSkillImport, initialLoading: settingsLoading } =
    useRuntimeSettings();
  const canImport = isAdmin || allowUserSkillImport;
  const canManageSkill = (skill: HostedSkill) => isAdmin || skill.owner === currentUsername;
  const visibleTabs = tabs.filter(
    (item) =>
      item === 'installed' ||
      (item === 'discover' && canImport) ||
      (item === 'configuration' && isAdmin),
  );
  const { groups, loading: groupsLoading, error: groupsError, triggerRefresh: refreshGroups } = useGroupData({
    refreshOnMount: true,
  });
  const [skills, setSkills] = useState<HostedSkill[]>([]);
  const selected = skills.find((skill) => skill.id === id);
  const publicationStatus = selected && skillPublicationStatus(selected, groups);
  const importedUrls = new Set(
    skills.flatMap(({ source }) => (source.type === 'skills-sh' ? [source.url] : [])),
  );
  const [loading, setLoading] = useState(true);
  // Upstream Skills load on their own, so a slow or offline server never holds up hosted ones.
  const [upstream, setUpstream] = useState<AccessibleSkillPreview>();
  const [upstreamError, setUpstreamError] = useState('');
  const [upstreamViewing, setUpstreamViewing] = useState<AccessibleSkillSource>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [publicationError, setPublicationError] = useState('');
  const publicationDialog = useRef<HTMLDialogElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [viewing, setViewing] = useState<RevisionView>();
  const [confirmRestore, setConfirmRestore] = useState(false);
  // Only the revision asked for last may open; see openRevision.
  const [viewRequests] = useState(createLatestRequest);
  // History, a viewed revision, and a restore confirmation belong to one Skill. Leaving it,
  // for example with the browser's back button, drops them and any revision still loading.
  useEffect(
    () => () => {
      viewRequests.cancel();
      setHistoryOpen(false);
      setViewing(undefined);
      setConfirmRestore(false);
    },
    [id, viewRequests],
  );
  const { showToast } = useToast();
  const [tab, setTab] = useState<(typeof tabs)[number]>('installed');
  const activeTab = visibleTabs.includes(tab) ? tab : 'installed';
  const [installedQuery, setInstalledQuery] = useState('');
  const installedTerm = installedQuery.trim().toLowerCase();
  const visibleSkills = skills.filter(({ name, description }) =>
    `${name} ${description}`.toLowerCase().includes(installedTerm),
  );
  const visibleUpstream = (upstream?.skills ?? []).filter(({ name, description }) =>
    `${name} ${description}`.toLowerCase().includes(installedTerm),
  );
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [results, setResults] = useState<SkillSearchResult[]>();
  const [importTarget, setImportTarget] = useState<SkillImport>();
  const [removal, setRemoval] = useState<HostedSkill>();

  useEffect(() => {
    let active = true;
    void apiGet<ApiResponse<HostedSkill[]>>('/skills').then((response) => {
      if (!active) return;
      if (response.success && response.data) setSkills(response.data);
      else setError(response.message || t('skills.requestFailed'));
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [revision, t]);

  useEffect(() => {
    let active = true;
    setUpstreamError('');
    void apiGet<ApiResponse<AccessibleSkillPreview>>('/skills/upstream').then((response) => {
      if (!active) return;
      if (response.success && response.data) setUpstream(response.data);
      else setUpstreamError(response.message || t('skills.requestFailed'));
    });
    return () => {
      active = false;
    };
  }, [revision, t]);

  const run = async (
    action: () => Promise<ApiResponse>,
    onSuccess: (data: HostedSkill) => void,
    reportError = setError,
  ) => {
    reportError('');
    setBusy(true);
    try {
      const result = await action();
      if (result.success) {
        onSuccess(result.data);
        return true;
      }
      reportError(result.message || t('skills.requestFailed'));
    } catch {
      reportError(t('skills.requestFailed'));
    } finally {
      setBusy(false);
    }
    return false;
  };

  const replaceSkill = (skill: HostedSkill) =>
    setSkills((current) => current.map((entry) => (entry.id === skill.id ? skill : entry)));

  // A revision view only belongs to the Skill it was opened for.
  const viewed = viewing && viewing.skillId === selected?.id ? viewing : undefined;
  const { changes: viewedChanges, added: addedSinceViewed } = compareRevisionFiles(
    viewed?.files ?? [],
    viewed ? (selected?.files ?? []) : [],
  );

  const closeHistory = () => {
    viewRequests.cancel();
    setHistoryOpen(false);
  };

  const closeRevision = () => {
    viewRequests.cancel();
    setViewing(undefined);
  };

  const openRevision = async (skill: HostedSkill, revisionNumber: number) => {
    setError('');
    const isLatest = viewRequests.start();
    const response = await apiGet<ApiResponse<Omit<RevisionView, 'skillId'>>>(
      `/skills/${skill.id}/revisions/${revisionNumber}`,
    );
    // The dialog stays usable while a revision loads. A response that arrives after another
    // revision was chosen, or after the dialog or the view was closed, must not replace what
    // is shown now, least of all under an open restore confirmation.
    if (!isLatest()) return;
    if (response.success && response.data) {
      setViewing({ ...response.data, skillId: skill.id });
      setHistoryOpen(false);
    } else {
      showToast(response.message || t('skills.requestFailed'), 'error');
    }
  };

  const restoreViewed = async (skill: HostedSkill, view: RevisionView) => {
    setError('');
    setBusy(true);
    try {
      const response = await apiPost<ApiResponse<HostedSkill> & { code?: string }>(
        `/skills/${skill.id}/revisions/${view.revision}/restore`,
        { expectedVersion: skill.version },
      );
      if (response.success && response.data) {
        replaceSkill(response.data);
        closeRevision();
        setRevision((current) => current + 1);
        showToast(t('skills.revisionRestored'), 'success');
      } else if (response.code === 'SKILL_VERSION_CONFLICT') {
        // Stay on the revision but load the latest version, so the change marks are
        // current and a retry is checked against it.
        setError(t('skills.revisionConflict'));
        setRevision((current) => current + 1);
      } else {
        setError(response.message || t('skills.requestFailed'));
      }
    } finally {
      setBusy(false);
      setConfirmRestore(false);
    }
  };

  const search = async (query: string) => {
    if (searching) return;
    setSearching(true);
    setSearchError('');
    setResults(undefined);
    try {
      const response = await apiGet<ApiResponse<SkillSearchResult[]>>(
        query ? `/skills/discover?q=${encodeURIComponent(query)}` : '/skills/discover',
      );
      if (response.success && response.data) setResults(response.data);
      else setSearchError(response.message || t('skills.requestFailed'));
    } catch {
      setSearchError(t('skills.requestFailed'));
    } finally {
      setSearching(false);
    }
  };

  const openTab = (next: (typeof tabs)[number]) => {
    setTab(next);
    if (next === 'discover' && !results && !searchError) void search('');
  };

  const publish = (skill: HostedSkill, publication: SkillPublicationUpdate) =>
    run(
      () => apiPut(`/skills/${skill.id}`, publication),
      (updated) => {
        replaceSkill(updated);
        publicationDialog.current?.close();
        showToast(t(skillPublicationFeedbackKey(skill, updated)), 'success');
      },
      setPublicationError,
    );

  const refresh = () => {
    setLoading(true);
    setError('');
    refreshGroups();
    setRevision((current) => current + 1);
  };

  const catalog = (
    <>
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <h1 className="hub-h1">{t('skills.title')}</h1>
        {canImport && (
          <button
            type="button"
            className="hub-btn primary"
            disabled={busy || loading}
            onClick={() => setImportTarget({})}
          >
            <Plus size={14} aria-hidden="true" />
            {t('skills.manualImport')}
          </button>
        )}
      </header>
      <div
        className="skill-tabs mb-5 flex flex-wrap gap-1"
        role="tablist"
        aria-label={t('skills.title')}
        onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next =
            event.key === 'Home' || event.key === 'End'
              ? visibleTabs[event.key === 'Home' ? 0 : visibleTabs.length - 1]
              : visibleTabs[
                  (visibleTabs.indexOf(activeTab) +
                    (event.key === 'ArrowRight' ? 1 : -1) +
                    visibleTabs.length) %
                    visibleTabs.length
                ];
          document.getElementById(`skills-tab-${next}`)?.focus();
          openTab(next);
        }}
      >
        {visibleTabs.map((item) => {
          const Icon = tabIcons[item];
          return (
            <button
              key={item}
              id={`skills-tab-${item}`}
              type="button"
              role="tab"
              aria-controls={`skills-panel-${item}`}
              aria-selected={activeTab === item}
              tabIndex={activeTab === item ? 0 : -1}
              className="skill-tab"
              onClick={() => openTab(item)}
            >
              <Icon size={16} aria-hidden="true" />
              {t(`skills.${item}`)}
              {item === 'installed' && !loading && (
                <span className="skill-count">{skills.length}</span>
              )}
            </button>
          );
        })}
      </div>
      {isAdmin && <SkillProxySettings hidden={activeTab !== 'configuration'} />}
      {canImport && (
        <section
          id="skills-panel-discover"
          role="tabpanel"
          aria-labelledby="skills-tab-discover"
          hidden={activeTab !== 'discover'}
          className="space-y-4"
        >
        <form
          className="hub-card skill-toolbar flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void search(query.trim());
          }}
        >
          <label className="flex min-w-0 grow basis-56 flex-col gap-1">
            <span className="hub-sect">{t('skills.searchCatalog')}</span>
            <span className="skill-search">
              <Search size={16} aria-hidden="true" />
              <input
                className="hub-input w-full"
                type="search"
                value={query}
                maxLength={100}
                onChange={(event) => setQuery(event.target.value)}
              />
            </span>
          </label>
          <button
            type="submit"
            className="hub-btn"
            disabled={searching || query.trim().length === 1}
          >
            {t('common.search')}
          </button>
        </form>
        {searching && !results && (
          <p className="hub-sub" role="status">
            {t('app.loading')}
          </p>
        )}
        {searchError && (
          <p className="text-[13px] text-[var(--hub-err)]" role="alert">
            {searchError}
          </p>
        )}
        {results?.length === 0 && (
          <p className="hub-sub" role="status">
            {t('skills.noResults')}
          </p>
        )}
        {!!results?.length && (
          <ul className="skill-grid">
            {results.map((result) => (
              <li key={result.url} className="hub-card skill-tile">
                <div className="min-w-0">
                  <a
                    className="inline-flex items-center gap-1 text-base font-semibold [overflow-wrap:anywhere] hover:underline"
                    href={result.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {result.name}
                    <ArrowUpRight size={14} className="shrink-0" aria-hidden="true" />
                  </a>
                  <p className="hub-sub [overflow-wrap:anywhere]">{result.source}</p>
                </div>
                <div className="hub-border-t mt-auto flex flex-wrap items-center justify-between gap-2 pt-3">
                  {result.installs !== null && (
                    <span className="text-xs text-[var(--hub-ink-2)] tabular-nums">
                      {t('skills.installCount', {
                        count: result.installs,
                        formatted: result.installs.toLocaleString(i18n.language),
                      })}
                    </span>
                  )}
                  <button
                    type="button"
                    className="hub-btn ms-auto"
                    disabled={busy || loading || importedUrls.has(result.url)}
                    aria-label={`${t(importedUrls.has(result.url) ? 'skills.imported' : 'skills.import')} ${result.name} (${result.source})`}
                    onClick={() => setImportTarget({ catalogUrl: result.url })}
                  >
                    {t(importedUrls.has(result.url) ? 'skills.imported' : 'skills.import')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        </section>
      )}
      <div
        id="skills-panel-installed"
        role="tabpanel"
        aria-labelledby="skills-tab-installed"
        hidden={activeTab !== 'installed'}
      >
        {error && (
          <p className="mb-4 text-[13px] text-[var(--hub-err)]" role="alert">
            {error}
          </p>
        )}
        {loading && (
          <p
            className="hub-card p-10 text-center text-[13px] text-[var(--hub-ink-3)]"
            role="status"
          >
            {t('app.loading')}
          </p>
        )}
        {!loading && (skills.length > 0 || visibleUpstream.length > 0) && (
          <label className="skill-search mb-4 flex max-w-sm">
            <span className="sr-only">{t('skills.searchInstalled')}</span>
            <Search size={16} aria-hidden="true" />
            <input
              className="hub-input w-full"
              type="search"
              placeholder={t('skills.searchInstalled')}
              value={installedQuery}
              onChange={(event) => setInstalledQuery(event.target.value)}
            />
          </label>
        )}
        {!loading && !visibleSkills.length && !visibleUpstream.length && !error && (
          <div className="hub-card skill-empty">
            <span className="skill-emblem size-10">
              <BookOpen size={19} aria-hidden="true" />
            </span>
            <p role="status">
              {t(
                skills.length || upstream?.skills.length ? 'skills.noResults' : 'skills.empty',
              )}
            </p>
            {!skills.length && canImport && (
              <button
                type="button"
                className="hub-btn"
                onClick={() => {
                  openTab('discover');
                  document.getElementById('skills-tab-discover')?.focus();
                }}
              >
                <Compass size={16} aria-hidden="true" />
                {t('skills.discover')}
              </button>
            )}
          </div>
        )}
        <ul className="skill-grid">
          {visibleSkills.map((skill) => {
            const status = skillPublicationStatus(skill, groups);
            return (
              <li key={skill.id}>
                <Link
                  className="hub-card skill-tile skill-installed"
                  to={`/skills?skill=${skill.id}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="skill-emblem size-9">
                      <FileText size={17} aria-hidden="true" />
                    </span>
                    <span
                      className={`hub-status ${status.label === 'skills.published' ? 'ok' : 'muted'}`}
                    >
                      <span className="hub-dot" aria-hidden="true" />
                      {groupsLoading || settingsLoading
                        ? t('app.loading')
                        : t(status.label, {
                            count:
                              status.label === 'skills.paused' ? status.configured : status.available,
                          })}
                    </span>
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <h2 className="text-base font-semibold [overflow-wrap:anywhere]">{skill.name}</h2>
                      <VisibilityLabel visibility={skill.visibility ?? 'private'} />
                    </div>
                    <p className="skill-description line-clamp-3">{skill.description}</p>
                  </div>
                  <div className="hub-border-t mt-auto flex items-center justify-between gap-2 pt-3 text-xs text-[var(--hub-ink-2)]">
                    <span className="flex min-w-0 flex-wrap items-center gap-2">
                      <span>{t('skills.files', { count: skill.files.length })}</span>
                      {skill.owner && (
                        <span className="truncate text-[var(--hub-ink-3)]">{skill.owner}</span>
                      )}
                    </span>
                    <ArrowRight size={16} className="shrink-0" aria-hidden="true" />
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
        {upstreamError && (
          <p className="mt-4 text-[13px] text-[var(--hub-err)]" role="alert">
            {upstreamError}
          </p>
        )}
        {!!visibleUpstream.length && (
          <section className="mt-8" aria-labelledby="upstream-skills-heading">
            <div className="mb-3">
              <h2 id="upstream-skills-heading" className="text-base font-semibold">
                {t('skills.upstream')}
              </h2>
              <p className="hub-sub max-w-[74ch]">{t('skills.upstreamHelp')}</p>
            </div>
            <ul className="skill-grid">
              {visibleUpstream.map((skill) => (
                <li key={`${skill.server}/${skill.uri}`}>
                  <button
                    type="button"
                    className="hub-card skill-tile text-left"
                    onClick={() => setUpstreamViewing(skill)}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="skill-emblem size-9">
                        <FileText size={17} aria-hidden="true" />
                      </span>
                      <span className="hub-tag">{skill.server}</span>
                    </div>
                    <div>
                      <h3 className="text-base font-semibold [overflow-wrap:anywhere]">
                        {skill.name}
                      </h3>
                      <p className="skill-description line-clamp-3">{skill.description}</p>
                    </div>
                    <div className="hub-border-t mt-auto flex items-center justify-between gap-2 pt-3 text-xs text-[var(--hub-ink-2)]">
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        <span>{t('skills.files', { count: skill.files?.length ?? 1 })}</span>
                        {skill.alsoProvidedBy?.length ? (
                          <span className="truncate text-[var(--hub-ink-3)]">
                            {t('skills.upstreamAlsoBy', {
                              servers: skill.alsoProvidedBy.join(', '),
                            })}
                          </span>
                        ) : null}
                      </span>
                      <ArrowRight size={16} className="shrink-0" aria-hidden="true" />
                    </div>
                  </button>
                </li>
              ))}
            </ul>
            {!!upstream?.unavailableServers.length && (
              <p className="hub-sub mt-3">
                {t('skills.upstreamUnavailable', {
                  servers: upstream.unavailableServers.join(', '),
                })}
              </p>
            )}
          </section>
        )}
        {!visibleUpstream.length && !!upstream?.unavailableServers.length && (
          <p className="hub-sub mt-4">
            {t('skills.upstreamUnavailable', { servers: upstream.unavailableServers.join(', ') })}
          </p>
        )}
        {upstreamViewing && (
          <UpstreamSkillPreview
            skill={upstreamViewing}
            onClose={() => setUpstreamViewing(undefined)}
          />
        )}
      </div>
    </>
  );

  const detail = (
    <div className="flex flex-col lg:-mb-10 lg:h-[calc(100dvh-96px)]">
      <Link
        to="/skills"
        className="mb-3 inline-flex items-center gap-2 text-sm text-[var(--hub-ink-3)] hover:text-[var(--hub-ink)]"
      >
        <ArrowLeft size={15} aria-hidden="true" />
        {t('skills.title')}
      </Link>
      {error && (
        <p className="mb-3 text-sm text-[var(--hub-err)]" role="alert">
          {error}
        </p>
      )}
      {!selected && (
        <p className="hub-sub" role="status">
          {loading ? t('app.loading') : !error && t('skills.notFound')}
        </p>
      )}
      {selected && publicationStatus && (
        <>
          <header className="mb-4 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <h1 className="hub-h1 [overflow-wrap:anywhere]">{selected.name}</h1>
              <div className="flex max-w-full flex-wrap items-center gap-2">
                <span
                  className={`hub-status ${
                    groupsLoading || settingsLoading
                      ? 'muted'
                      : skillPublicationTone(publicationStatus.label)
                  }`}
                  role="status"
                >
                  <span className="hub-dot" aria-hidden="true" />
                  {groupsLoading || settingsLoading
                    ? t('app.loading')
                    : t(publicationStatus.label, {
                        count:
                          publicationStatus.label === 'skills.paused'
                            ? publicationStatus.configured
                            : publicationStatus.available,
                      })}
                </span>
                {canManageSkill(selected) && (
                  <button
                    type="button"
                    className="hub-btn"
                    aria-haspopup="dialog"
                    disabled={busy || loading}
                    onClick={() => {
                      setPublicationError('');
                      publicationDialog.current?.showModal();
                    }}
                  >
                    <Settings2 size={14} aria-hidden="true" />
                    {t('skills.managePublication')}
                  </button>
                )}
                {canManageSkill(selected) && (
                  <button
                    type="button"
                    className="hub-btn"
                    aria-haspopup="dialog"
                    disabled={busy || loading}
                    onClick={() => setHistoryOpen(true)}
                  >
                    <History size={14} aria-hidden="true" />
                    {t('skills.history')}
                  </button>
                )}
                <button
                  type="button"
                  className="hub-btn"
                  disabled={busy || loading}
                  onClick={refresh}
                  aria-label={t('common.refresh')}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                </button>
                {canManageSkill(selected) && (
                  <button
                    type="button"
                    className="hub-btn danger"
                    disabled={busy}
                    onClick={() => setRemoval(selected)}
                  >
                    {t('common.delete')}
                  </button>
                )}
              </div>
            </div>
            <details>
              <summary className="hub-sub w-fit cursor-pointer">{t('skills.about')}</summary>
              <p className="skill-description max-w-[74ch]">{selected.description}</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="hub-sect">{t('skills.owner')}</span>
                <span className="hub-sub">{selected.owner}</span>
                <VisibilityLabel visibility={selected.visibility ?? 'private'} className="hub-tag" />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="hub-sect">{t('skills.source')}</span>
                <span className="hub-sub min-w-0 [overflow-wrap:anywhere]">
                  {selected.source.type === 'directory'
                    ? t('skills.directory')
                    : selected.source.url.replace(/^https:\/\//, '')}
                </span>
                {selected.source.type !== 'directory' && (
                  <code className="hub-tag">{selected.source.commit.slice(0, 12)}</code>
                )}
              </div>
            </details>
          </header>
          {viewed ? (
            <>
              <div
                className="hub-card hub-card-pad mb-3 flex flex-wrap items-start justify-between gap-3"
                role="status"
              >
                <div className="min-w-0 space-y-1">
                  <p className="font-semibold">
                    {t('skills.revisionViewing', { revision: viewed.revision })}
                  </p>
                  <p className="hub-sub flex flex-wrap gap-x-2 [overflow-wrap:anywhere]">
                    {formatRevisionDate(viewed.createdAt, i18n.language) && (
                      <time dateTime={viewed.createdAt}>
                        {formatRevisionDate(viewed.createdAt, i18n.language)}
                      </time>
                    )}
                    <span>{revisionActorLabel(t, viewed.actor)}</span>
                    <code className="hub-tag">{viewed.version.slice(0, 12)}</code>
                  </p>
                  <p className="hub-sub">{t('skills.revisionViewingHelp')}</p>
                  {addedSinceViewed.length > 0 && (
                    <p className="hub-sub [overflow-wrap:anywhere]">
                      {t('skills.revisionFilesAdded', { files: addedSinceViewed.join(', ') })}
                    </p>
                  )}
                </div>
                <div className="flex min-w-0 max-w-full flex-wrap gap-2">
                  {/* Short labels; the accessible name keeps the full text. */}
                  <button
                    type="button"
                    className="hub-btn"
                    disabled={busy}
                    onClick={closeRevision}
                    aria-label={t('skills.revisionBackToCurrent')}
                  >
                    <ArrowLeft size={14} className="rtl:rotate-180" aria-hidden="true" />
                    {t('skills.revisionCurrent')}
                  </button>
                  {viewed.version !== selected.version && (
                    <button
                      type="button"
                      className="hub-btn primary"
                      disabled={busy}
                      onClick={() => setConfirmRestore(true)}
                      aria-label={t('skills.revisionRestoreThis')}
                    >
                      <RotateCcw size={14} aria-hidden="true" />
                      {t('skills.revisionRestore')}
                    </button>
                  )}
                </div>
              </div>
              <SkillFileBrowser
                key={`files-${selected.id}-revision-${viewed.revision}`}
                skill={{ id: selected.id, files: viewed.files, version: viewed.version }}
                revision={revision}
                fileEndpoint={`/skills/${selected.id}/revisions/${viewed.revision}/file`}
                changes={viewedChanges}
              />
              <ConfirmDialog
                isOpen={confirmRestore}
                title={t('skills.revisionRestoreThis')}
                message={t('skills.revisionRestoreConfirm', { revision: viewed.revision })}
                onClose={() => setConfirmRestore(false)}
                confirmDisabled={busy}
                onConfirm={() => void restoreViewed(selected, viewed)}
              />
            </>
          ) : (
            <SkillFileBrowser key={`files-${selected.id}`} skill={selected} revision={revision} />
          )}
          {canManageSkill(selected) && (
            <dialog
              key={selected.id}
              ref={publicationDialog}
              aria-labelledby="skill-publication-title"
              className="hub-card hub-card-pad fixed inset-0 m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-xl overflow-auto text-[var(--hub-ink)] shadow-xl backdrop:bg-black/50"
              onCancel={(event) => {
                if (busy) event.preventDefault();
              }}
              onClick={(event) => {
                if (!busy && event.target === event.currentTarget) {
                  publicationDialog.current?.close();
                }
              }}
            >
              <SkillPublicationForm
                skill={selected}
                groups={groups}
                groupsLoading={groupsLoading || settingsLoading}
                groupsError={groupsError}
                globalRoute={routingConfig.enableGlobalRoute}
                isAdmin={isAdmin}
                currentUsername={currentUsername}
                busy={busy || loading}
                error={publicationError}
                onClose={() => publicationDialog.current?.close()}
                onSave={(publication) => publish(selected, publication)}
              />
            </dialog>
          )}
          {canManageSkill(selected) && historyOpen && (
            <dialog
              key={`history-${selected.id}`}
              ref={(node) => {
                if (node && !node.open) node.showModal();
              }}
              aria-labelledby="skill-history-title"
              className="hub-card hub-card-pad fixed inset-0 m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-xl overflow-auto text-[var(--hub-ink)] shadow-xl backdrop:bg-black/50"
              onClose={closeHistory}
              onClick={(event) => {
                if (!busy && event.target === event.currentTarget) closeHistory();
              }}
            >
              <SkillRevisionHistory
                skill={selected}
                onClose={closeHistory}
                onRestored={(skill) => {
                  replaceSkill(skill);
                  closeRevision();
                  closeHistory();
                  setRevision((current) => current + 1);
                  showToast(t('skills.revisionRestored'), 'success');
                }}
                onConflict={() => setRevision((current) => current + 1)}
                onView={(revisionNumber) => void openRevision(selected, revisionNumber)}
              />
            </dialog>
          )}
        </>
      )}
    </div>
  );

  return (
    <div className="skills-workspace">
      {id ? detail : catalog}
      {importTarget && (
        <SkillImportDialog
          target={importTarget}
          onClose={() => setImportTarget(undefined)}
          onImported={(skill) => {
            setSkills((current) => [...current, skill]);
            setInstalledQuery('');
            navigate(`/skills?skill=${skill.id}`);
            setImportTarget(undefined);
          }}
        />
      )}
      <ConfirmDialog
        isOpen={!!removal}
        variant="danger"
        title={t('common.delete')}
        message={t('skills.removeConfirm', { name: removal?.name })}
        onClose={() => setRemoval(undefined)}
        confirmDisabled={busy}
        onConfirm={() => {
          if (!removal) return;
          void run(
            () => apiDelete(`/skills/${removal.id}`),
            () => {
              setSkills((current) => current.filter(({ id }) => id !== removal.id));
              setRemoval(undefined);
              navigate('/skills', { replace: true });
            },
          );
        }}
      />
    </div>
  );
}

export default function SkillsPage() {
  const { auth } = useAuth();
  return auth.user ? <SkillManager /> : <Navigate to="/login" replace />;
}
