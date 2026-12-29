import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Edit3, Plus, Trash2, Users as UsersIcon, X } from 'lucide-react';
import { ApiResponse, User, UserGroupMemberSummary, UserGroupSummary } from '@/types';
import { apiDelete, apiGet, apiPost, apiPut } from '@/utils/fetchInterceptor';

interface UserGroupsPanelProps {
  users: User[];
  refreshSignal?: number;
  createSignal?: number;
  onCountChange?: (count: number) => void;
  onMembershipChanged?: () => void;
}

const UserGroupsPanel: React.FC<UserGroupsPanelProps> = ({
  users,
  refreshSignal = 0,
  createSignal = 0,
  onCountChange,
  onMembershipChanged,
}) => {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<UserGroupSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showFormModal, setShowFormModal] = useState(false);
  const [editingGroup, setEditingGroup] = useState<UserGroupSummary | null>(null);
  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [savingForm, setSavingForm] = useState(false);

  const [groupToDelete, setGroupToDelete] = useState<UserGroupSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [membersGroup, setMembersGroup] = useState<UserGroupSummary | null>(null);
  const [membersLoading, setMembersLoading] = useState(false);
  const [memberSummaries, setMemberSummaries] = useState<UserGroupMemberSummary[]>([]);
  const [selectedManualUsers, setSelectedManualUsers] = useState<string[]>([]);
  const [savingMembers, setSavingMembers] = useState(false);

  const fetchGroups = useCallback(async () => {
    try {
      setLoading(true);
      const res: ApiResponse<UserGroupSummary[]> = await apiGet('/user-groups');
      if (!res.success || !Array.isArray(res.data)) {
        setError(res.message || t('userGroups.fetchError'));
        return;
      }
      setGroups(res.data);
      onCountChange?.(res.data.length);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('userGroups.fetchError'));
    } finally {
      setLoading(false);
    }
  }, [onCountChange, t]);

  useEffect(() => {
    void fetchGroups();
  }, [fetchGroups, refreshSignal]);

  const openCreateModal = useCallback(() => {
    setEditingGroup(null);
    setFormName('');
    setFormDescription('');
    setShowFormModal(true);
  }, []);

  useEffect(() => {
    if (createSignal > 0) {
      openCreateModal();
    }
  }, [createSignal, openCreateModal]);

  const openEditModal = (group: UserGroupSummary) => {
    setEditingGroup(group);
    setFormName(group.name);
    setFormDescription(group.description || '');
    setShowFormModal(true);
  };

  const handleSaveGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = formName.trim();
    if (!trimmedName) {
      setError(t('userGroups.nameRequired'));
      return;
    }

    try {
      setSavingForm(true);
      const payload = {
        name: trimmedName,
        description: formDescription.trim(),
      };
      const res: ApiResponse<UserGroupSummary> = editingGroup
        ? await apiPut(`/user-groups/${encodeURIComponent(editingGroup.id)}`, payload)
        : await apiPost('/user-groups', payload);
      if (!res.success) {
        setError(res.message || t('userGroups.saveError'));
        return;
      }
      setShowFormModal(false);
      setError(null);
      await fetchGroups();
      onMembershipChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('userGroups.saveError'));
    } finally {
      setSavingForm(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!groupToDelete) return;
    try {
      setDeleting(true);
      const res: ApiResponse = await apiDelete(
        `/user-groups/${encodeURIComponent(groupToDelete.id)}`,
      );
      if (!res.success) {
        setError(res.message || t('userGroups.deleteError'));
        setGroupToDelete(null);
        return;
      }
      setGroupToDelete(null);
      setError(null);
      await fetchGroups();
      onMembershipChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('userGroups.deleteError'));
      setGroupToDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const openMembersModal = async (group: UserGroupSummary) => {
    setMembersGroup(group);
    setMembersLoading(true);
    try {
      const res: ApiResponse<UserGroupMemberSummary[]> = await apiGet(
        `/user-groups/${encodeURIComponent(group.id)}/members`,
      );
      if (!res.success || !Array.isArray(res.data)) {
        setError(res.message || t('userGroups.membersFetchError'));
        setMembersGroup(null);
        return;
      }
      setMemberSummaries(res.data);
      setSelectedManualUsers(
        res.data.filter((m) => m.sources.includes('manual')).map((m) => m.username),
      );
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('userGroups.membersFetchError'));
      setMembersGroup(null);
    } finally {
      setMembersLoading(false);
    }
  };

  const toggleManualMember = (username: string) => {
    setSelectedManualUsers((prev) =>
      prev.includes(username) ? prev.filter((u) => u !== username) : [...prev, username],
    );
  };

  const handleSaveMembers = async () => {
    if (!membersGroup) return;
    try {
      setSavingMembers(true);
      const res: ApiResponse<UserGroupMemberSummary[]> = await apiPut(
        `/user-groups/${encodeURIComponent(membersGroup.id)}/members`,
        { usernames: selectedManualUsers },
      );
      if (!res.success) {
        setError(res.message || t('userGroups.membersSaveError'));
        return;
      }
      setMembersGroup(null);
      setError(null);
      await fetchGroups();
      onMembershipChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('userGroups.membersSaveError'));
    } finally {
      setSavingMembers(false);
    }
  };

  const externalSourcesByUsername = new Map<string, string[]>();
  for (const member of memberSummaries) {
    const externalSources = member.sources.filter((s) => s !== 'manual');
    if (externalSources.length > 0) {
      externalSourcesByUsername.set(member.username, externalSources);
    }
  }

  return (
    <div>
      {error && (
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
            <span className="truncate text-[13px]">{error}</span>
          </div>
          <button className="hub-icon-btn sm" onClick={() => setError(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {loading ? (
        <div className="hub-card p-10 text-center" style={{ color: 'var(--hub-ink-3)' }}>
          {t('app.loading')}
        </div>
      ) : groups.length === 0 ? (
        <div className="hub-card p-10 text-center" style={{ color: 'var(--hub-ink-3)' }}>
          <div className="flex flex-col items-center gap-3">
            <div
              className="grid place-items-center"
              style={{
                width: 40,
                height: 40,
                borderRadius: 10,
                border: '1px solid var(--hub-line)',
                background: 'var(--hub-bg-2)',
              }}
            >
              <UsersIcon size={18} />
            </div>
            <div className="font-medium" style={{ color: 'var(--hub-ink-2)', fontSize: 13 }}>
              {t('userGroups.empty')}
            </div>
            <button
              onClick={openCreateModal}
              className="hub-btn ghost sm"
              style={{ color: 'var(--hub-accent)' }}
            >
              <Plus size={13} /> {t('userGroups.add')}
            </button>
          </div>
        </div>
      ) : (
        <div className="hub-card @container">
          <div className="hub-row head hub-mono hub-grid-groups">
            <div>{t('userGroups.name')}</div>
            <div className="hidden @[700px]:block">{t('userGroups.description')}</div>
            <div>{t('userGroups.members')}</div>
            <div className="text-right">{t('users.actions')}</div>
          </div>
          {groups.map((group) => (
            <div key={group.id} className="hub-row hover hub-grid-groups">
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className="grid place-items-center flex-shrink-0"
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 7,
                    background: 'var(--hub-bg-2)',
                    border: '1px solid var(--hub-line)',
                    color: 'var(--hub-ink-2)',
                  }}
                >
                  <UsersIcon size={13} />
                </div>
                <span
                  className="truncate font-medium"
                  style={{ color: 'var(--hub-ink)', fontSize: 13 }}
                >
                  {group.name}
                </span>
              </div>
              <div
                className="hidden @[700px]:block truncate"
                style={{ color: 'var(--hub-ink-3)', fontSize: 13 }}
              >
                {group.description || '—'}
              </div>
              <div className="hub-mono" style={{ color: 'var(--hub-ink-2)', fontSize: 13 }}>
                <span className="hub-num">{group.memberCount}</span>
              </div>
              <div className="flex items-center justify-end gap-1.5">
                <span className="hidden @[700px]:inline-flex">
                  <button className="hub-btn sm" onClick={() => void openMembersModal(group)}>
                    <UsersIcon size={12} /> {t('userGroups.manageMembers')}
                  </button>
                </span>
                <span className="@[700px]:hidden">
                  <button
                    className="hub-icon-btn sm"
                    onClick={() => void openMembersModal(group)}
                    aria-label={t('userGroups.manageMembers')}
                    title={t('userGroups.manageMembers')}
                  >
                    <UsersIcon size={13} />
                  </button>
                </span>
                <button
                  className="hub-icon-btn sm"
                  onClick={() => openEditModal(group)}
                  aria-label={t('users.edit')}
                  title={t('users.edit')}
                >
                  <Edit3 size={13} />
                </button>
                <button
                  className="hub-icon-btn sm danger"
                  onClick={() => setGroupToDelete(group)}
                  aria-label={t('common.delete')}
                  title={t('common.delete')}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {showFormModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="hub-card w-full max-w-md p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-semibold" style={{ color: 'var(--hub-ink)' }}>
                {editingGroup ? t('userGroups.editTitle') : t('userGroups.createTitle')}
              </h2>
              <button
                type="button"
                className="hub-icon-btn sm"
                onClick={() => setShowFormModal(false)}
              >
                <X size={14} />
              </button>
            </div>
            <form onSubmit={(e) => void handleSaveGroup(e)} className="space-y-4">
              <div>
                <label
                  htmlFor="user-group-name"
                  className="block text-xs font-medium mb-1"
                  style={{ color: 'var(--hub-ink-2)' }}
                >
                  {t('userGroups.name')} *
                </label>
                <input
                  id="user-group-name"
                  type="text"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-md"
                  style={{
                    border: '1px solid var(--hub-line)',
                    background: 'var(--hub-bg)',
                    color: 'var(--hub-ink)',
                  }}
                  maxLength={120}
                  required
                />
              </div>
              <div>
                <label
                  htmlFor="user-group-description"
                  className="block text-xs font-medium mb-1"
                  style={{ color: 'var(--hub-ink-2)' }}
                >
                  {t('userGroups.description')}
                </label>
                <textarea
                  id="user-group-description"
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-md"
                  style={{
                    border: '1px solid var(--hub-line)',
                    background: 'var(--hub-bg)',
                    color: 'var(--hub-ink)',
                  }}
                  rows={3}
                  maxLength={500}
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  className="hub-btn"
                  onClick={() => setShowFormModal(false)}
                  disabled={savingForm}
                >
                  {t('common.cancel')}
                </button>
                <button type="submit" className="hub-btn primary" disabled={savingForm}>
                  {savingForm ? t('common.saving') : t('common.save')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {membersGroup && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="hub-card w-full max-w-lg p-6">
            <div className="flex items-center justify-between mb-1.5">
              <h2 className="text-base font-semibold" style={{ color: 'var(--hub-ink)' }}>
                {t('userGroups.membersModalTitle', { name: membersGroup.name })}
              </h2>
              <button
                type="button"
                className="hub-icon-btn sm"
                onClick={() => setMembersGroup(null)}
              >
                <X size={14} />
              </button>
            </div>
            <p className="text-xs mb-4" style={{ color: 'var(--hub-ink-3)' }}>
              {t('userGroups.membersModalHint')}
            </p>
            {membersLoading ? (
              <div className="py-8 text-center text-sm" style={{ color: 'var(--hub-ink-3)' }}>
                {t('app.loading')}
              </div>
            ) : (
              <div
                className="max-h-72 overflow-y-auto rounded-lg mb-4"
                style={{
                  border: '1px solid var(--hub-line)',
                  background: 'var(--hub-bg)',
                }}
              >
                {users.map((user, index) => {
                  const checked = selectedManualUsers.includes(user.username);
                  const externalSources = externalSourcesByUsername.get(user.username) || [];
                  return (
                    <label
                      key={user.username}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 cursor-pointer text-[13px] transition-colors hover:bg-[var(--hub-bg-2)]"
                      style={{
                        borderBottom:
                          index < users.length - 1 ? '1px solid var(--hub-line)' : undefined,
                      }}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleManualMember(user.username)}
                          className="rounded"
                        />
                        <span
                          className="truncate font-medium hub-mono"
                          style={{ color: 'var(--hub-ink)' }}
                        >
                          {user.username}
                        </span>
                        {user.email && (
                          <span className="truncate text-xs" style={{ color: 'var(--hub-ink-3)' }}>
                            ({user.email})
                          </span>
                        )}
                      </div>
                      {externalSources.length > 0 && (
                        <div className="flex items-center gap-1 flex-shrink-0">
                          {externalSources.map((src) => (
                            <span
                              key={src}
                              className="px-1.5 py-0.5 text-[11px] rounded hub-mono"
                              style={{
                                background: 'var(--hub-bg-2)',
                                border: '1px solid var(--hub-line)',
                                color: 'var(--hub-ink-2)',
                              }}
                            >
                              {src}
                            </span>
                          ))}
                        </div>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="hub-btn"
                onClick={() => setMembersGroup(null)}
                disabled={savingMembers}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="hub-btn primary"
                onClick={() => void handleSaveMembers()}
                disabled={savingMembers || membersLoading}
              >
                {savingMembers ? t('common.saving') : t('common.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {groupToDelete && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="hub-card max-w-md w-full p-6">
            <h3 className="text-base font-semibold mb-2" style={{ color: 'var(--hub-ink)' }}>
              {t('userGroups.confirmDelete')}
            </h3>
            <p className="text-sm mb-6" style={{ color: 'var(--hub-ink-3)' }}>
              {t('userGroups.deleteWarning', { name: groupToDelete.name })}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="hub-btn"
                onClick={() => setGroupToDelete(null)}
                disabled={deleting}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="hub-btn danger"
                onClick={() => void handleConfirmDelete()}
                disabled={deleting}
              >
                {t('common.delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default UserGroupsPanel;
