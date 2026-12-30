import { useState, useEffect, useRef, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiResponse, Group, GroupFormData, IGroupServerConfig } from '@/types';
import { useGroupData } from '@/hooks/useGroupData';
import { useServerData } from '@/hooks/useServerData';
import { useCostData } from '@/hooks/useCostData';
import { ServerToolConfig } from './ServerToolConfig';
import GroupVisibilityFields from './GroupVisibilityFields';
import GroupSkillsDelivery from './GroupSkillsDelivery';
import { useAuth } from '@/contexts/AuthContext';
import GroupBuiltinPublication, { type BuiltinSelection } from './GroupBuiltinPublication';
import {
  builtinKinds,
  type BuiltinCatalog,
  type BuiltinKind,
  type BuiltinPublicationItem,
} from '@/hooks/useBuiltinCatalog';
import GroupSkillSelection from './GroupSkillSelection';
import GroupSkillPreview from './GroupSkillPreview';
import { useGroupSkillPreview } from '@/hooks/useGroupSkillPreview';
import { apiPut, apiRequest } from '@/utils/fetchInterceptor';
import type { GroupSkillChanges, HostedSkill } from '../../../src/types/hostedSkill';

export type GroupFormSection = 'general' | 'servers' | 'skills' | BuiltinKind;

interface GroupFormProps {
  group?: Group;
  initialSection: GroupFormSection;
  canManageSkills: boolean;
  skills?: HostedSkill[];
  skillsFailed: boolean;
  builtins: BuiltinCatalog;
  onSkillsSaved: (updated: HostedSkill[]) => void;
  onClose: () => void;
}

const GroupForm = ({
  group,
  initialSection,
  canManageSkills,
  skills,
  skillsFailed,
  builtins,
  onSkillsSaved,
  onClose,
}: GroupFormProps) => {
  const { auth } = useAuth();
  const { t } = useTranslation();
  const { createGroup, updateGroup } = useGroupData();
  const { allServers } = useServerData();
  const { serverCosts } = useCostData();
  const dialog = useRef<HTMLDialogElement>(null);
  const fieldsetRef = useRef<HTMLFieldSetElement>(null);
  const backdropPress = useRef(false);
  const [section, setSection] = useState(initialSection);
  const [groupId, setGroupId] = useState(group?.id);
  const [selection, setSelection] = useState<Record<string, boolean>>({});
  const canManageBuiltins = Boolean(auth.user?.isAdmin);
  const builtinKind = section === 'prompts' || section === 'resources' ? section : undefined;
  const builtinCatalog = builtinKind ? builtins[builtinKind] : undefined;
  const [builtinSelection, setBuiltinSelection] = useState<BuiltinSelection>({
    prompts: {},
    resources: {},
  });
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [formData, setFormData] = useState<GroupFormData>({
    visibility: group ? group.visibility : 'private',
    sharedWithUserGroups: group?.sharedWithUserGroups ?? [],
    sharedWithUsers: group?.sharedWithUsers ?? [],
    name: group?.name ?? '',
    description: group?.description ?? '',
    instructions: group?.instructions ?? '',
    skillsDelivery: group?.skillsDelivery ?? 'native',
    servers: group?.servers ?? [],
  });

  const [savedGroup, setSavedGroup] = useState(formData);
  const skillPreviewId = useId();
  const showSkillPreview = Boolean(
    groupId &&
      section === 'skills' &&
      savedGroup.skillsDelivery !== 'off' &&
      (!canManageSkills || savedGroup.servers.length > 0),
  );
  const { retry: retrySkills, ...skillPreview } = useGroupSkillPreview(
    groupId ?? '',
    showSkillPreview,
    JSON.stringify([
      savedGroup.servers,
      savedGroup.skillsDelivery,
      skills?.map(({ id, version, enabled, groupIds }) => [
        id,
        version,
        enabled,
        groupId ? groupIds.includes(groupId) : false,
      ]),
      allServers.map((s) => [s.name, s.status, s.config?.proxySkills]),
    ]),
  );
  const getServerLabel = (serverName: string) => {
    const entry = savedGroup.servers.find((s) =>
      typeof s === 'string' ? s === serverName : s.name === serverName,
    );
    return typeof entry === 'object' && entry.alias?.trim() ? entry.alias.trim() : serverName;
  };
  const changedFields = (Object.keys(formData) as (keyof GroupFormData)[]).filter(
    (key) => JSON.stringify(formData[key]) !== JSON.stringify(savedGroup[key]),
  );
  const groupChanged = changedFields.length > 0;
  const changes: GroupSkillChanges = { add: [], remove: [] };
  let affectedSkills = 0;
  let selectedSkills = 0;
  for (const skill of skills ?? []) {
    const linked = groupId !== undefined && skill.groupIds.includes(groupId);
    const selected = selection[skill.id] ?? linked;
    if (selected !== linked) changes[selected ? 'add' : 'remove'].push(skill.id);
    if (selected) {
      selectedSkills++;
      if (skill.enabled) affectedSkills++;
    }
  }
  const skillsChanged = changes.add.length + changes.remove.length > 0;

  const tabCounts: Partial<Record<GroupFormSection, number>> = {
    servers: formData.servers.length,
    skills: skills ? selectedSkills : undefined,
  };
  const builtinChanges = builtinKinds.flatMap((kind) => {
    const items = builtins[kind].items;
    if (!items) return [];
    let selectedCount = 0;
    const changes = items.flatMap((item) => {
      const linked = groupId !== undefined && Boolean(item.groupIds?.includes(groupId));
      const draft = builtinSelection[kind][item.id];
      const selected = typeof draft === 'boolean' ? draft : linked;
      if (selected) selectedCount++;
      return selected !== linked ? [{ kind, item, linked: selected }] : [];
    });
    tabCounts[kind] = selectedCount;
    return changes;
  });

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (fieldsetRef.current) fieldsetRef.current.scrollTop = 0;
  }, [section]);

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>,
  ) => {
    const { name, value } = e.target;
    setFormData((prev) => ({
      ...prev,
      [name]: value,
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    setError(null);

    let groupSaved = false;
    let skillsSaved = false;
    let builtinsSaved = false;
    let savingBuiltins = false;
    const saveGroup = async (id: string) => {
      if (!groupChanged) return;
      const result = await updateGroup(
        id,
        Object.fromEntries(changedFields.map((key) => [key, formData[key]])),
      );
      if (!result?.success) throw new Error(result?.message || t('groups.updateError'));
      setSavedGroup(formData);
      groupSaved = true;
    };
    const saveSkills = async (id: string) => {
      if (!skillsChanged) return;
      const result = await apiRequest<ApiResponse<HostedSkill[]>>(`/groups/${id}/skills`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes),
      });
      if (!result.success || !result.data) {
        setSection('skills');
        throw new Error(result.message || t('skills.requestFailed'));
      }
      onSkillsSaved(result.data);
      setSelection({});
      skillsSaved = true;
    };

    const saveBuiltins = async (id: string) => {
      if (!canManageBuiltins) return;
      savingBuiltins = true;
      for (const { kind, item, linked } of builtinChanges) {
        const endpoint = `/${kind}/${encodeURIComponent(item.id)}/groups/${encodeURIComponent(id)}`;
        const result = await apiPut<ApiResponse<BuiltinPublicationItem>>(endpoint, { linked });
        const updated = result.data;
        if (!result.success || !updated) {
          setSection(kind);
          throw new Error(
            `${item.name || ('uri' in item ? item.uri : item.id)} · ${result.message || t('builtinPublication.failed')}`,
          );
        }
        builtins[kind].update(updated);
        setBuiltinSelection((current) => {
          const remaining = { ...current[kind] };
          delete remaining[item.id];
          return { ...current, [kind]: remaining };
        });
        builtinsSaved = true;
      }
    };

    try {
      if (!formData.name.trim()) {
        setSection('general');
        setError(t('groups.nameRequired'));
        return;
      }
      let id = groupId;
      if (!id) {
        const { name, description, servers, ...settings } = formData;
        const result = await createGroup(name, description, servers, settings);
        const createdId = result?.data?.id;
        if (!result?.success || !createdId) {
          throw new Error(result?.message || t('groups.createError'));
        }
        id = createdId;
        setGroupId(id);
        setSavedGroup(formData);
        groupSaved = true;
        await saveSkills(id);
      } else if (savedGroup.skillsDelivery === 'off' && formData.skillsDelivery !== 'off') {
        // Update the selection before the endpoint starts serving Skills again.
        await saveSkills(id);
        await saveGroup(id);
      } else {
        await saveGroup(id);
        await saveSkills(id);
      }
      await saveBuiltins(id);
      dialog.current?.close();
      onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(
        savingBuiltins
          ? t(
              groupSaved || skillsSaved || builtinsSaved
                ? 'builtinPublication.partialSave'
                : 'builtinPublication.saveFailed',
              { message },
            )
          : groupSaved
            ? t('groups.skillsSaveAfterGroup', { message })
            : skillsSaved
              ? t('groups.groupSaveAfterSkills', { message })
              : message,
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const cancel = () => {
    if (isSubmitting) return;
    dialog.current?.close();
    onClose();
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="group-form-title"
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
      onMouseDown={(event) => {
        backdropPress.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (backdropPress.current && event.target === event.currentTarget) cancel();
        backdropPress.current = false;
      }}
      className="hub-card fixed inset-0 m-auto h-[min(42rem,90dvh)] w-[calc(100%-2rem)] max-w-3xl overflow-hidden p-0 shadow-lg backdrop:bg-black/50"
    >
      <div className="flex h-full flex-col">
        <div className="shrink-0 px-5 pt-5 pb-3">
          <h2
            id="group-form-title"
            className="mb-3 break-words text-xl font-semibold text-[var(--hub-ink)]"
          >
            {groupId ? `${t('groups.edit')} · ${savedGroup.name}` : t('groups.addNew')}
          </h2>
          <div
            role="group"
            aria-label={t('groups.configureGroupCapabilities')}
            className="flex flex-wrap gap-2"
          >
            {(
              [
                ['general', 'groups.generalSettings'],
                ['servers', 'nav.servers'],
                ['skills', 'skills.title'],
                ...(canManageBuiltins
                  ? ([
                      ['prompts', 'pages.prompts.title'],
                      ['resources', 'pages.resources.title'],
                    ] as const)
                  : []),
              ] as const
            ).map(([item, label]) => (
              <button
                key={item}
                type="button"
                autoFocus={initialSection === item}
                aria-pressed={section === item}
                className="skill-tab"
                onClick={() => setSection(item)}
              >
                {t(label)}
                {tabCounts[item] !== undefined && ` (${tabCounts[item]})`}
              </button>
            ))}
          </div>

          {error && (
            <div
              role="alert"
              className="mt-3 rounded-md border border-[var(--hub-line)] bg-red-100 p-3 text-red-700"
            >
              {error}
            </div>
          )}
        </div>

        <form
          onSubmit={handleSubmit}
          autoComplete="off"
          noValidate
          className="flex flex-col flex-1 min-h-0"
        >
          <fieldset
            ref={fieldsetRef}
            disabled={isSubmitting}
            className="min-h-0 min-w-0 flex-1 overflow-y-auto px-5 py-2 [scrollbar-gutter:stable]"
          >
            {builtinKind && builtinCatalog && canManageBuiltins && (
              <GroupBuiltinPublication
                key={builtinKind}
                groupId={groupId}
                kind={builtinKind}
                items={builtinCatalog.items}
                error={builtinCatalog.error}
                onRetry={builtinCatalog.retry}
                selection={builtinSelection[builtinKind]}
                onChange={(id, selected) =>
                  setBuiltinSelection((current) => ({
                    ...current,
                    [builtinKind]: { ...current[builtinKind], [id]: selected },
                  }))
                }
              />
            )}
            <div className={section === 'general' ? 'space-y-4' : 'hidden'}>
              <div>
                <label
                  className="block text-[var(--hub-ink-2)] text-sm font-bold mb-2"
                  htmlFor="name"
                >
                  {t('groups.name')} *
                </label>
                <input
                  type="text"
                  id="name"
                  name="name"
                  value={formData.name}
                  onChange={handleChange}
                  className="hub-input w-full"
                  placeholder={t('groups.namePlaceholder')}
                  required
                />
              </div>

              <div>
                <label
                  className="block text-[var(--hub-ink-2)] text-sm font-bold mb-2"
                  htmlFor="instructions"
                >
                  {t('groups.instructions')}
                </label>
                <textarea
                  id="instructions"
                  name="instructions"
                  value={formData.instructions}
                  onChange={handleChange}
                  rows={3}
                  className="w-full border border-[var(--hub-line)] bg-[var(--hub-surface)] rounded-md px-3 py-2 text-[var(--hub-ink)] placeholder:text-[var(--hub-ink-3)] focus:outline-none focus:border-[var(--hub-ink-2)]"
                  placeholder={t('groups.instructionsPlaceholder')}
                />
                <p className="text-xs text-[var(--hub-ink-3)] mt-1">
                  {t('groups.instructionsHelp')}
                </p>
              </div>

              <GroupVisibilityFields
                groupId={groupId}
                defaultExpanded={!formData.visibility}
                value={formData}
                onChange={(access) => setFormData((previous) => ({ ...previous, ...access }))}
              />
            </div>

            <div className={section === 'servers' ? undefined : 'hidden'}>
              <ServerToolConfig
                servers={allServers}
                value={formData.servers as IGroupServerConfig[]}
                onChange={(servers) => setFormData((prev) => ({ ...prev, servers }))}
                className="border border-[var(--hub-line)] rounded-lg p-4 bg-[var(--hub-bg-2)]"
                serverCosts={serverCosts}
                skillsDelivery={formData.skillsDelivery}
              />
            </div>
            <div className={section === 'skills' ? 'space-y-4' : 'hidden'}>
              <GroupSkillsDelivery
                value={formData.skillsDelivery}
                onChange={(skillsDelivery) =>
                  setFormData((draft) => ({ ...draft, skillsDelivery }))
                }
                affectedSkills={
                  groupId && savedGroup.skillsDelivery !== 'off' ? affectedSkills : 0
                }
              />
              {canManageSkills && (
                <GroupSkillSelection
                  groupId={groupId}
                  skills={skills}
                  failed={skillsFailed}
                  selection={selection}
                  onChange={(id, checked) =>
                    setSelection((current) => ({ ...current, [id]: checked }))
                  }
                />
              )}
              {showSkillPreview && (
                <GroupSkillPreview
                  {...skillPreview}
                  id={skillPreviewId}
                  serverLabel={getServerLabel}
                  onRetry={retrySkills}
                  hideHosted={canManageSkills}
                  className="border-t border-[var(--hub-line-2)] pt-4"
                />
              )}
            </div>
          </fieldset>

          <div className="flex justify-end space-x-2 p-5 pt-3 border-t border-[var(--hub-line-2)] flex-shrink-0">
            <button type="button" onClick={cancel} className="hub-btn" disabled={isSubmitting}>
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              className="hub-btn primary"
              disabled={
                isSubmitting ||
                (!!groupId && !groupChanged && !skillsChanged && !builtinChanges.length)
              }
            >
              {isSubmitting ? t('common.submitting') : t(groupId ? 'common.save' : 'common.create')}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
};

export default GroupForm;
