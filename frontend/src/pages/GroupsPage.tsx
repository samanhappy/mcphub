import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Download, Upload, AlertCircle, X } from 'lucide-react';
import { ApiResponse, Group } from '@/types';
import { useAuth } from '@/contexts/AuthContext';
import { apiGet } from '@/utils/fetchInterceptor';
import type { HostedSkill } from '../../../src/types/hostedSkill';
import { builtinKinds, useBuiltinCatalog } from '@/hooks/useBuiltinCatalog';
import { useGroupData } from '@/hooks/useGroupData';
import { useServerData } from '@/hooks/useServerData';
import GroupForm, { type GroupFormSection } from '@/components/GroupForm';
import { conflictingPluginNames, marketplacePluginName } from '../../../src/utils/marketplaceBase';
import GroupCard from '@/components/GroupCard';
import GroupImportForm from '@/components/GroupImportForm';
import TemplateExportForm from '@/components/TemplateExportForm';
import TemplateImportForm from '@/components/TemplateImportForm';
import { serverCostRevision } from '@/utils/costRevision';
import { useCostData } from '@/hooks/useCostData';

const GroupsPage: React.FC = () => {
  const { t } = useTranslation();
  const { auth } = useAuth();
  const isAuthenticated = Boolean(auth.user);
  const canManageGroupSkills = (group?: Group) =>
    Boolean(auth.user && (!group || auth.user.isAdmin || group.owner === auth.user.username));
  const {
    groups,
    loading: groupsLoading,
    error: groupError,
    setError: setGroupError,
    deleteGroup,
    triggerRefresh,
  } = useGroupData({ refreshOnMount: true });
  const conflicts = conflictingPluginNames(groups);
  const { allServers } = useServerData({ refreshOnMount: true });
  const { groupCosts } = useCostData(JSON.stringify([groups, serverCostRevision(allServers)]));

  const [groupForm, setGroupForm] = useState<{ group?: Group; section: GroupFormSection } | null>(
    null,
  );
  const [showImportForm, setShowImportForm] = useState(false);
  const [showTemplateExport, setShowTemplateExport] = useState(false);
  const [showTemplateImport, setShowTemplateImport] = useState(false);
  const [skills, setSkills] = useState<HostedSkill[]>();
  const [skillsFailed, setSkillsFailed] = useState(false);
  const prompts = useBuiltinCatalog('prompts', auth.user?.username);
  const resources = useBuiltinCatalog('resources', auth.user?.username);
  const builtins = { prompts, resources };

  useEffect(() => {
    if (!isAuthenticated) return;
    const controller = new AbortController();
    void apiGet<ApiResponse<HostedSkill[]>>('/skills', { signal: controller.signal }).then(
      (result) => {
        if (controller.signal.aborted) return;
        if (result.success && result.data) setSkills(result.data);
        else setSkillsFailed(true);
      },
    );
    return () => controller.abort();
  }, [isAuthenticated]);

  const updateSkills = (updated: HostedSkill[]) => {
    const byId = new Map(updated.map((skill) => [skill.id, skill]));
    setSkills((current) => current?.map((skill) => byId.get(skill.id) ?? skill));
  };

  const openAddForm = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.focus();
    setGroupForm({ section: 'general' });
  };

  const handleDeleteGroup = async (groupId: string) => {
    const result = await deleteGroup(groupId);
    if (!result || !result.success) {
      setGroupError(result?.message || t('groups.deleteError'));
    }
  };

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="hub-h1">{t('pages.groups.title')}</h1>
          <p className="hub-sub">
            <span className="hub-num">{groups.length}</span> {t('common.countGroup', { count: groups.length })}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="hub-btn" onClick={() => setShowImportForm(true)}>
            <Upload size={13} /> {t('groupImport.button')}
          </button>
          <button className="hub-btn" onClick={() => setShowTemplateExport(true)}>
            <Download size={13} /> {t('template.exportButton')}
          </button>
          <button className="hub-btn" onClick={() => setShowTemplateImport(true)}>
            <Upload size={13} /> {t('template.importButton')}
          </button>
          <button className="hub-btn primary" onClick={openAddForm}>
            <Plus size={13} /> {t('groups.add')}
          </button>
        </div>
      </div>

      {groupError && (
        <div
          className="hub-card flex items-center justify-between gap-3 mb-4"
          style={{
            padding: '10px 14px',
            borderColor: 'oklch(0.85 0.1 25)',
            background: 'oklch(0.97 0.03 25)',
            color: 'oklch(0.4 0.18 25)',
          }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle size={14} className="flex-shrink-0" />
            <span className="truncate text-[13px]">{groupError}</span>
          </div>
          <button className="hub-icon-btn sm" onClick={() => setGroupError(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {isAuthenticated &&
        builtinKinds.map((kind) => {
          const { error, retry } = builtins[kind];
          return (
            error !== null && (
              <div key={kind} className="hub-card mb-3 flex flex-wrap items-center gap-2 px-3 py-2">
                <p role="alert" className="hub-sub flex-1">
                  <strong>{t(`pages.${kind}.title`)}</strong>
                  {' · '}
                  {error || t('builtinPublication.failed')}
                </p>
                <button
                  type="button"
                  className="hub-btn sm"
                  aria-label={`${t('builtinPublication.retry')} · ${t(`pages.${kind}.title`)}`}
                  onClick={retry}
                >
                  {t('builtinPublication.retry')}
                </button>
              </div>
            )
          );
        })}

      {groupsLoading ? (
        <div className="hub-card p-6 text-center" style={{ color: 'var(--hub-ink-3)' }}>
          {t('app.loading')}
        </div>
      ) : groups.length === 0 ? (
        <div className="hub-card p-10 text-center" style={{ color: 'var(--hub-ink-3)' }}>
          {t('groups.noGroups')}
        </div>
      ) : (
        // Cards in a row share their height until a preview opens, which must not stretch its neighbor.
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5 has-[[data-skill-preview]]:items-start">
          {groups.map((group) => (
            <GroupCard
              key={group.id}
              group={group}
              pluginName={
                conflicts.has(marketplacePluginName(group)) ? '' : marketplacePluginName(group)
              }
              servers={allServers}
              onEdit={(group, section) => setGroupForm({ group, section })}
              onDelete={handleDeleteGroup}
              cost={groupCosts.find((c) => c.id === group.id)}
              prompts={prompts.items}
              resources={resources.items}
              skills={
                isAuthenticated
                  ? skills?.filter((skill) => skill.groupIds.includes(group.id))
                  : undefined
              }
            />
          ))}
          <button
            onClick={openAddForm}
            className="flex items-center justify-center text-[var(--hub-ink-3)] hover:text-[var(--hub-ink-2)] transition-colors"
            style={{
              border: '1px dashed var(--hub-line)',
              borderRadius: 10,
              minHeight: 200,
              background: 'transparent',
              cursor: 'pointer',
            }}
          >
            <div className="text-center">
              <div
                className="grid place-items-center mx-auto mb-2"
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 10,
                  border: '1px solid var(--hub-line)',
                }}
              >
                <Plus size={16} />
              </div>
              <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--hub-ink-2)' }}>
                {t('groups.add')}
              </div>
              <div style={{ fontSize: 12, marginTop: 2 }}>{t('groups.addNew')}</div>
            </div>
          </button>
        </div>
      )}

      {showImportForm && (
        <GroupImportForm
          onSuccess={() => {
            setShowImportForm(false);
            triggerRefresh();
          }}
          onCancel={() => setShowImportForm(false)}
        />
      )}

      {groupForm && (
        <GroupForm
          group={groupForm.group}
          initialSection={groupForm.section}
          canManageSkills={canManageGroupSkills(groupForm.group)}
          skills={canManageGroupSkills(groupForm.group) ? skills : undefined}
          skillsFailed={skillsFailed}
          builtins={builtins}
          onSkillsSaved={updateSkills}
          onClose={() => setGroupForm(null)}
        />
      )}

      {showTemplateExport && (
        <TemplateExportForm groups={groups} onCancel={() => setShowTemplateExport(false)} />
      )}

      {showTemplateImport && (
        <TemplateImportForm
          onSuccess={triggerRefresh}
          onCancel={() => setShowTemplateImport(false)}
        />
      )}
    </div>
  );
};

export default GroupsPage;
