import { Link, useSearchParams } from 'react-router-dom';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { User } from '@/types';
import { useUserData } from '@/hooks/useUserData';
import { useAuth } from '@/contexts/AuthContext';
import AddUserForm from '@/components/AddUserForm';
import EditUserForm from '@/components/EditUserForm';
import UserGroupsPanel from '@/components/UserGroupsPanel';
import { useRoleLabels } from '@/roles/useRoleLabels';
import {
  KeyRound,
  Edit3,
  Trash2,
  User as UserIcon,
  Plus,
  AlertCircle,
  X,
  RefreshCw,
  Pause,
  Play,
} from 'lucide-react';
import DeleteDialog from '@/components/ui/DeleteDialog';
import { StatusDot } from '@/components/ui/StatusDot';

const UsersPage: React.FC = () => {
  const { t } = useTranslation();
  const { auth } = useAuth();
  const currentUser = auth.user;
  const {
    users,
    loading: usersLoading,
    error: userError,
    setError: setUserError,
    deleteUser,
    updateUser,
    triggerRefresh,
  } = useUserData();

  const [statusChangePending, setStatusChangePending] = useState(false);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [userToDelete, setUserToDelete] = useState<string | null>(null);
  const [groupCount, setGroupCount] = useState<number>(0);
  const [groupRefreshSignal, setGroupRefreshSignal] = useState(0);
  const [groupCreateSignal, setGroupCreateSignal] = useState(0);
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') === 'groups' ? 'groups' : 'users';
  const roleLabels = useRoleLabels(users);

  const setActiveTab = (tab: 'users' | 'groups') => {
    const next = new URLSearchParams(searchParams);
    if (tab === 'groups') {
      next.set('tab', 'groups');
    } else {
      next.delete('tab');
    }
    setSearchParams(next, { replace: true });
  };

  const toggleUserStatus = async (user: User) => {
    setStatusChangePending(true);
    setUserError(null);
    try {
      const result = await updateUser(user.username, { disabled: !user.disabled });
      if (!result?.success) setUserError(result?.message || t('users.statusError'));
    } finally {
      setStatusChangePending(false);
    }
  };

  if (!currentUser?.isAdmin) {
    return (
      <div className="hub-card p-6 text-center" style={{ color: 'var(--hub-err)' }}>
        {t('users.adminRequired')}
      </div>
    );
  }

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-4 mb-4">
        <div>
          <h1 className="hub-h1">{t('pages.users.title')}</h1>
          <p className="hub-sub">
            {activeTab === 'users' ? (
              <>
                <span className="hub-num">{users.length}</span>{' '}
                {t('common.countUser', { count: users.length })}
              </>
            ) : (
              <>
                <span className="hub-num">{groupCount}</span>{' '}
                {t('userGroups.countLabel', { count: groupCount })}
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            className="hub-btn"
            onClick={() => {
              if (activeTab === 'users') {
                triggerRefresh();
              } else {
                setGroupRefreshSignal((n) => n + 1);
              }
            }}
            aria-label={t('common.refresh')}
          >
            <RefreshCw size={13} /> {t('common.refresh')}
          </button>
          {activeTab === 'users' ? (
            <button className="hub-btn primary" onClick={() => setShowAddForm(true)}>
              <Plus size={13} /> {t('users.add')}
            </button>
          ) : (
            <button className="hub-btn primary" onClick={() => setGroupCreateSignal((n) => n + 1)}>
              <Plus size={13} /> {t('userGroups.add')}
            </button>
          )}
        </div>
      </div>

      <div
        className="flex items-center gap-1 mb-6"
        style={{ borderBottom: '1px solid var(--hub-line)' }}
        role="tablist"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'users'}
          className="px-3 py-2 text-sm font-medium transition-colors"
          style={{
            color: activeTab === 'users' ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
            borderBottom:
              activeTab === 'users' ? '2px solid var(--hub-accent)' : '2px solid transparent',
            marginBottom: -1,
          }}
          onClick={() => setActiveTab('users')}
        >
          {t('nav.users')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'groups'}
          className="px-3 py-2 text-sm font-medium transition-colors"
          style={{
            color: activeTab === 'groups' ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
            borderBottom:
              activeTab === 'groups' ? '2px solid var(--hub-accent)' : '2px solid transparent',
            marginBottom: -1,
          }}
          onClick={() => setActiveTab('groups')}
        >
          {t('userGroups.title')}
        </button>
      </div>

      {activeTab === 'groups' ? (
        <UserGroupsPanel
          users={users}
          refreshSignal={groupRefreshSignal}
          createSignal={groupCreateSignal}
          onCountChange={setGroupCount}
          onMembershipChanged={() => triggerRefresh()}
        />
      ) : (
        <>
          {userError && (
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
                <span className="truncate text-[13px]">{userError}</span>
              </div>
              <button className="hub-icon-btn sm" onClick={() => setUserError(null)}>
                <X size={13} />
              </button>
            </div>
          )}

          {usersLoading || (users.length > 0 && roleLabels.status === 'loading') ? (
            <div className="hub-card p-10 text-center" style={{ color: 'var(--hub-ink-3)' }}>
              {t('app.loading')}
            </div>
          ) : users.length === 0 ? (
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
                  <UserIcon size={18} />
                </div>
                <div className="font-medium" style={{ color: 'var(--hub-ink-2)', fontSize: 13 }}>
                  {t('users.noUsers')}
                </div>
                <button
                  onClick={() => setShowAddForm(true)}
                  className="hub-btn ghost sm"
                  style={{ color: 'var(--hub-accent)' }}
                >
                  {t('users.addFirst')}
                </button>
              </div>
            </div>
          ) : (
            <div className="hub-card @container">
              <div className="hub-row head hub-mono hub-grid-users">
                <div>{t('users.username')}</div>
                <div className="hidden @[780px]:block">{t('users.email')}</div>
                <div className="hidden @[580px]:block">{t('users.role')}</div>
                <div>{t('users.status')}</div>
                <div className="text-right">{t('users.actions')}</div>
              </div>
              {users.map((user) => {
                const isCurrentUser = currentUser?.username === user.username;
                const role =
                  roleLabels.status === 'ready' ? roleLabels.roles[user.username] : undefined;
                return (
                  <div key={user.username} className="hub-row hover hub-grid-users">
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className="grid place-items-center flex-shrink-0 hub-mono"
                        style={{
                          width: 28,
                          height: 28,
                          borderRadius: 7,
                          background: 'var(--hub-bg-2)',
                          border: '1px solid var(--hub-line)',
                          color: 'var(--hub-ink-2)',
                          fontWeight: 600,
                          fontSize: 12,
                        }}
                      >
                        {user.username.charAt(0).toUpperCase()}
                      </div>
                      <span
                        className="hub-mono truncate"
                        style={{ fontSize: 13, color: 'var(--hub-ink)' }}
                      >
                        {user.username}
                      </span>
                      {isCurrentUser && (
                        <span className="hub-tag accent" style={{ fontSize: 10 }}>
                          {t('users.currentUser')}
                        </span>
                      )}
                    </div>
                    <div className="hidden @[780px]:flex items-center min-w-0">
                      <span
                        className="truncate"
                        style={{
                          fontSize: 13,
                          color: user.email ? 'var(--hub-ink)' : 'var(--hub-ink-3)',
                        }}
                      >
                        {user.email || '—'}
                      </span>
                    </div>
                    <div className="hidden @[580px]:flex items-center gap-1.5 flex-wrap">
                      {role ? (
                        <>
                          <StatusDot
                            kind={role.isAdministrator ? 'ok' : 'muted'}
                            label={role.labelKey ? t(role.labelKey) : role.name}
                          />
                          {!role.isAdministrator && user.allowStdioInstall && (
                            <span
                              className="hub-tag"
                              style={{ fontSize: 10 }}
                              title={t('users.allowStdioInstall')}
                            >
                              {t('users.stdioBadge')}
                            </span>
                          )}
                        </>
                      ) : (
                        <span style={{ fontSize: 13, color: 'var(--hub-ink-3)' }}>—</span>
                      )}
                    </div>
                    <StatusDot
                      kind={user.disabled ? 'muted' : 'ok'}
                      label={t(user.disabled ? 'users.suspended' : 'users.active')}
                    />
                    <div className="flex justify-end gap-1">
                      {!isCurrentUser && (
                        <>
                          <span className="hidden @[580px]:inline-flex">
                            <button
                              className="hub-btn sm"
                              disabled={statusChangePending}
                              onClick={() => void toggleUserStatus(user)}
                            >
                              {t(user.disabled ? 'users.reactivate' : 'users.suspend')}
                            </button>
                          </span>
                          <span className="@[580px]:hidden">
                            <button
                              className="hub-icon-btn sm"
                              disabled={statusChangePending}
                              onClick={() => void toggleUserStatus(user)}
                              title={t(user.disabled ? 'users.reactivate' : 'users.suspend')}
                              aria-label={t(user.disabled ? 'users.reactivate' : 'users.suspend')}
                            >
                              {user.disabled ? <Play size={13} /> : <Pause size={13} />}
                            </button>
                          </span>
                        </>
                      )}
                      <Link
                        to={`/credentials?user=${encodeURIComponent(user.username)}`}
                        className="hub-icon-btn sm"
                        title={t('credentials.title')}
                        aria-label={`${t('credentials.title')}: ${user.username}`}
                      >
                        <KeyRound size={13} />
                      </Link>
                      <button
                        onClick={() => setEditingUser(user)}
                        className="hub-icon-btn sm"
                        title={t('users.edit')}
                      >
                        <Edit3 size={13} />
                      </button>
                      {!isCurrentUser && (
                        <button
                          onClick={() => setUserToDelete(user.username)}
                          className="hub-icon-btn sm danger"
                          title={t('users.delete')}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {showAddForm && (
            <AddUserForm
              onAdd={() => {
                setShowAddForm(false);
                triggerRefresh();
              }}
              onCancel={() => setShowAddForm(false)}
            />
          )}

          {editingUser && (
            <EditUserForm
              user={editingUser}
              onEdit={() => {
                setEditingUser(null);
                triggerRefresh();
              }}
              onCancel={() => setEditingUser(null)}
            />
          )}

          <DeleteDialog
            isOpen={!!userToDelete}
            onClose={() => setUserToDelete(null)}
            onConfirm={async () => {
              if (userToDelete) {
                const result = await deleteUser(userToDelete);
                if (!result?.success) {
                  setUserError(result?.message || t('users.deleteError'));
                }
                setUserToDelete(null);
              }
            }}
            serverName={userToDelete || ''}
            isGroup={false}
            isUser={true}
          />
        </>
      )}
    </div>
  );
};

export default UsersPage;
