import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Edit3, Lock, Plus, Search, Shield, Trash2 } from 'lucide-react';
import ConfirmDialog from '../../components/ui/ConfirmDialog';
import { useToast } from '../../contexts/ToastContext';
import { Modal } from './Modal';
import { RoleDetailModal } from './RoleDetailModal';
import { formatDateTime } from './format';
import { SortableTh, TableFooter, paginate, totalPages, type SortDirection } from './tableControls';
import {
  createRole,
  deleteRole,
  resolveRbacErrorMessage,
  updateRole,
} from './api';
import {
  ADMINISTRATOR_ROLE_SLUG,
  buildDuplicateSlug,
  groupPermissionsByModule,
  moduleLabelKey,
  permissionLabelKey,
  resolveRoleDescription,
  resolveRoleName,
  withDependencies,
  withoutDependents,
  type AuthorizationAction,
  type EeAssignmentRecord,
  type EeRoleRecord,
  type RbacCatalog,
} from './types';

interface RolesTabProps {
  roles: EeRoleRecord[];
  catalog: RbacCatalog | null;
  membersByRoleId: ReadonlyMap<string, EeAssignmentRecord[]>;
  usernameById: ReadonlyMap<string, string>;
  onChanged: () => Promise<void>;
}

const PAGE_SIZE = 10;
const ROLE_FORM_ID = 'ee-rbac-role-form';
/** Bounds the chip row; the detail modal lists the full set. */
const MAX_VISIBLE_MODULES = 3;

const FORM_ERROR_STYLE: React.CSSProperties = {
  borderColor: 'oklch(0.85 0.1 25)',
  background: 'oklch(0.97 0.03 25)',
  color: 'oklch(0.4 0.18 25)',
};

/** An unreadable timestamp must still order deterministically. */
const timestamp = (value: string | null | undefined): number => {
  const parsed = Date.parse(value ?? '');
  return Number.isNaN(parsed) ? 0 : parsed;
};

export const RolesTab: React.FC<RolesTabProps> = ({
  roles,
  catalog,
  membersByRoleId,
  usernameById,
  onChanged,
}) => {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();

  const [search, setSearch] = useState('');
  const [sortField, setSortField] = useState('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [page, setPage] = useState(1);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<EeRoleRecord | null>(null);
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedPermissions, setSelectedPermissions] = useState<Set<AuthorizationAction>>(
    new Set(),
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [detailRole, setDetailRole] = useState<EeRoleRecord | null>(null);
  const [deletingRole, setDeletingRole] = useState<EeRoleRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const dependencies = catalog?.dependencies ?? {};

  const memberCount = (role: EeRoleRecord): number => membersByRoleId.get(role.id)?.length ?? 0;

  const filteredRoles = useMemo(() => {
    const query = search.trim().toLowerCase();
    const matched = query
      ? roles.filter((role) => {
          // Built-in roles are shown through the locale bundle, so the stored
          // English text alone would make a localized search miss them.
          const haystack = [
            resolveRoleName(role, t),
            role.name,
            role.slug,
            resolveRoleDescription(role, t) ?? '',
            role.description ?? '',
            ...role.permissions,
          ];
          return haystack.some((value) => value.toLowerCase().includes(query));
        })
      : roles;
    return [...matched].sort((a, b) => {
      let comparison: number;
      if (sortField === 'updatedAt') {
        comparison = timestamp(a.updatedAt) - timestamp(b.updatedAt);
      } else if (sortField === 'type') {
        comparison = Number(b.isBuiltin) - Number(a.isBuiltin);
      } else if (sortField === 'members') {
        comparison = memberCount(a) - memberCount(b);
      } else {
        comparison = resolveRoleName(a, t).localeCompare(resolveRoleName(b, t));
      }
      return sortDirection === 'asc' ? comparison : -comparison;
    });
  }, [roles, search, sortField, sortDirection, membersByRoleId, t]);

  const visibleRoles = paginate(filteredRoles, page, PAGE_SIZE);

  const handleSort = (field: string) => {
    if (field === sortField) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
    setPage(1);
  };

  const openCreateModal = () => {
    setEditingRole(null);
    setSlug('');
    setName('');
    setDescription('');
    setSelectedPermissions(new Set());
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (role: EeRoleRecord) => {
    setEditingRole(role);
    setSlug(role.slug);
    setName(role.name);
    setDescription(role.description ?? '');
    setSelectedPermissions(new Set(role.permissions));
    setFormError(null);
    setModalOpen(true);
  };

  /**
   * The two built-in roles cannot be edited, so copying one is the only way to
   * start a custom role from a known permission set instead of an empty form.
   */
  const openDuplicateModal = (role: EeRoleRecord) => {
    setDetailRole(null);
    setEditingRole(null);
    setSlug(buildDuplicateSlug(role.slug));
    setName(t('eeRbac.roles.duplicateName', { name: resolveRoleName(role, t) }));
    setDescription(role.description ?? '');
    setSelectedPermissions(new Set(role.permissions));
    setFormError(null);
    setModalOpen(true);
  };

  const closeModal = () => {
    if (submitting) return;
    setModalOpen(false);
    setEditingRole(null);
    setFormError(null);
  };

  const togglePermission = (action: AuthorizationAction) => {
    setSelectedPermissions((prev) =>
      prev.has(action)
        ? withoutDependents(prev, action, dependencies)
        : withDependencies(new Set([...prev, action]), dependencies),
    );
  };

  const selectModule = (actions: readonly AuthorizationAction[]) => {
    setSelectedPermissions((prev) => withDependencies(new Set([...prev, ...actions]), dependencies));
  };

  const clearModule = (actions: readonly AuthorizationAction[]) => {
    setSelectedPermissions((prev) => {
      let next = new Set(prev);
      for (const action of actions) {
        next = withoutDependents(next, action, dependencies);
      }
      return next;
    });
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);

    const trimmedName = name.trim();
    const trimmedSlug = slug.trim();
    const permissions = Array.from(selectedPermissions);

    if ((!editingRole && !trimmedSlug) || !trimmedName) {
      setFormError(t('eeRbac.roles.form.requiredFields'));
      return;
    }

    setSubmitting(true);
    try {
      const response = editingRole
        ? await updateRole(editingRole.id, {
            name: trimmedName,
            description,
            permissions,
          })
        : await createRole({
            slug: trimmedSlug,
            name: trimmedName,
            description,
            permissions,
          });

      if (!response.success) {
        setFormError(resolveRbacErrorMessage(response, t));
        return;
      }

      showToast(
        editingRole
          ? t('eeRbac.roles.updatedToast')
          : t('eeRbac.roles.createdToast'),
        'success',
      );
      setModalOpen(false);
      setEditingRole(null);
      await onChanged();
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingRole) return;
    setDeleting(true);
    try {
      const response = await deleteRole(deletingRole.id);
      if (!response.success) {
        showToast(resolveRbacErrorMessage(response, t), 'error');
        return;
      }
      showToast(t('eeRbac.roles.deletedToast'), 'success');
      setDeletingRole(null);
      await onChanged();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="hub-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hub-line)] px-4 py-3">
          <div className="relative w-full max-w-sm">
            <Search
              size={14}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--hub-ink-3)]"
              aria-hidden="true"
            />
            <input
              type="search"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
              placeholder={t('eeRbac.roles.searchPlaceholder')}
              aria-label={t('eeRbac.roles.searchPlaceholder')}
              className="hub-input pl-8!"
            />
          </div>
          <button
            type="button"
            className="hub-btn primary"
            onClick={openCreateModal}
            disabled={!catalog}
            title={catalog ? undefined : t('eeRbac.roles.form.catalogUnavailable')}
          >
            <Plus size={13} aria-hidden="true" />
            {t('eeRbac.roles.createButton')}
          </button>
        </div>

        {filteredRoles.length === 0 ? (
          <div className="p-10 text-center text-sm text-[var(--hub-ink-3)]">
            {roles.length === 0 ? t('eeRbac.roles.empty') : t('eeRbac.roles.noMatches')}
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-[var(--hub-line)] bg-[var(--hub-bg-2)] text-xs uppercase tracking-wider text-[var(--hub-ink-3)]">
                    <SortableTh
                      label={t('eeRbac.roles.columns.role')}
                      field="name"
                      activeField={sortField}
                      direction={sortDirection}
                      onSort={handleSort}
                    />
                    <SortableTh
                      label={t('eeRbac.roles.columns.type')}
                      field="type"
                      activeField={sortField}
                      direction={sortDirection}
                      onSort={handleSort}
                      className="whitespace-nowrap px-4 py-2.5 font-medium"
                    />
                    <SortableTh
                      label={t('eeRbac.roles.columns.members')}
                      field="members"
                      activeField={sortField}
                      direction={sortDirection}
                      onSort={handleSort}
                      className="whitespace-nowrap px-4 py-2.5 font-medium"
                    />
                    <th className="px-4 py-2.5 font-medium">
                      {t('eeRbac.roles.columns.permissions')}
                    </th>
                    <SortableTh
                      label={t('eeRbac.roles.columns.updatedAt')}
                      field="updatedAt"
                      activeField={sortField}
                      direction={sortDirection}
                      onSort={handleSort}
                      className="whitespace-nowrap px-4 py-2.5 font-medium"
                    />
                    <th className="whitespace-nowrap px-4 py-2.5 text-right font-medium">
                      {t('eeRbac.roles.columns.actions')}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--hub-line)]">
                  {visibleRoles.map((role) => {
                    const displayName = resolveRoleName(role, t);
                    const displayDescription = resolveRoleDescription(role, t);
                    const isAdministrator =
                      role.isBuiltin && role.slug === ADMINISTRATOR_ROLE_SLUG;
                    const groups = catalog
                      ? groupPermissionsByModule(role.permissions, catalog.modules)
                      : [];
                    const members = memberCount(role);
                    const createdBy = role.createdBy
                      ? t('eeRbac.roles.createdBy', {
                          name: usernameById.get(role.createdBy) ?? role.createdBy,
                        })
                      : t('eeRbac.roles.createdBySystem');

                    return (
                      <tr
                        key={role.id}
                        className="transition-colors hover:bg-[var(--hub-surface-hover)]"
                      >
                        <td className="px-4 py-2.5">
                          <div className="flex items-center gap-2 font-medium text-[var(--hub-ink)]">
                            <Shield
                              size={14}
                              className="shrink-0 text-[var(--hub-ink-3)]"
                              aria-hidden="true"
                            />
                            <span>{displayName}</span>
                          </div>
                          <div className="mt-0.5 hub-mono text-[11px] text-[var(--hub-ink-3)]">
                            {role.slug}
                          </div>
                          {/* Reserved even when empty so every row keeps the same height. */}
                          <div
                            className="mt-1 line-clamp-2 min-h-[2rem] max-w-md text-xs text-[var(--hub-ink-2)]"
                            title={displayDescription ?? undefined}
                          >
                            {displayDescription}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5">
                          <span className={`hub-tag${role.isBuiltin ? '' : ' accent'}`}>
                            {role.isBuiltin
                              ? t('eeRbac.roles.builtinBadge')
                              : t('eeRbac.roles.customBadge')}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5">
                          {members === 0 ? (
                            <span className="text-xs text-[var(--hub-ink-3)]">—</span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setDetailRole(role)}
                              aria-label={`${t('eeRbac.roles.columns.members')}: ${members}`}
                              className="hub-num text-xs text-[var(--hub-ink)] underline decoration-[var(--hub-line)] underline-offset-2 hover:decoration-[var(--hub-ink-3)]"
                            >
                              {members}
                            </button>
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="flex max-w-lg flex-wrap gap-1">
                            {groups.slice(0, MAX_VISIBLE_MODULES).map((group) => (
                              <span key={group.id} className="hub-tag">
                                {t(moduleLabelKey(group.id))} {group.actions.length}
                              </span>
                            ))}
                            {groups.length > MAX_VISIBLE_MODULES && (
                              <span
                                className="hub-tag muted"
                                title={groups
                                  .slice(MAX_VISIBLE_MODULES)
                                  .map((group) => t(moduleLabelKey(group.id)))
                                  .join(', ')}
                              >
                                +{groups.length - MAX_VISIBLE_MODULES}
                              </span>
                            )}
                            {isAdministrator && (
                              <span className="hub-tag accent">
                                {t('eeRbac.roles.protectedOperationsTag')}
                              </span>
                            )}
                            {groups.length === 0 && !isAdministrator && (
                              <span className="text-xs text-[var(--hub-ink-3)]">
                                {t('eeRbac.roles.emptyPermissions')}
                              </span>
                            )}
                          </div>
                          <div className="mt-1 flex items-center gap-2 text-[11px] text-[var(--hub-ink-3)]">
                            <span className="hub-num">
                              {t('eeRbac.permissions.actionCount', {
                                count: role.permissions.length,
                              })}
                            </span>
                            <button
                              type="button"
                              onClick={() => setDetailRole(role)}
                              aria-label={`${t('eeRbac.roles.detailsButton')}: ${displayName}`}
                              className="underline hover:text-[var(--hub-ink-2)]"
                            >
                              {t('eeRbac.roles.detailsButton')}
                            </button>
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-xs text-[var(--hub-ink-2)]">
                          <div className="hub-num">
                            {formatDateTime(role.updatedAt, i18n.language)}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[var(--hub-ink-3)]">
                            {createdBy}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              className="hub-icon-btn sm"
                              onClick={() => openDuplicateModal(role)}
                              title={t('eeRbac.roles.duplicateButton')}
                              aria-label={`${t('eeRbac.roles.duplicateButton')}: ${displayName}`}
                            >
                              <Copy size={13} aria-hidden="true" />
                            </button>
                            {role.isBuiltin ? (
                              <span className="hub-tag">
                                <Lock size={11} className="mr-1" aria-hidden="true" />
                                {t('eeRbac.roles.protectedLabel')}
                              </span>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="hub-icon-btn sm"
                                  onClick={() => openEditModal(role)}
                                  title={t('eeRbac.roles.editButton')}
                                  aria-label={`${t('eeRbac.roles.editButton')}: ${displayName}`}
                                >
                                  <Edit3 size={13} aria-hidden="true" />
                                </button>
                                <button
                                  type="button"
                                  className="hub-icon-btn sm"
                                  style={{ color: 'var(--hub-err)' }}
                                  onClick={() => setDeletingRole(role)}
                                  title={t('eeRbac.roles.deleteButton')}
                                  aria-label={`${t('eeRbac.roles.deleteButton')}: ${displayName}`}
                                >
                                  <Trash2 size={13} aria-hidden="true" />
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <TableFooter
              page={page}
              pageSize={PAGE_SIZE}
              total={filteredRoles.length}
              onPageChange={(next) =>
                setPage(Math.min(next, totalPages(filteredRoles.length, PAGE_SIZE)))
              }
            />
          </>
        )}
      </div>

      <Modal
        open={modalOpen}
        title={
          editingRole
            ? t('eeRbac.roles.form.editTitle')
            : t('eeRbac.roles.form.createTitle')
        }
        onClose={closeModal}
        closeDisabled={submitting}
        maxWidthClass="max-w-3xl"
        footer={
          <>
            <button type="button" className="hub-btn" onClick={closeModal} disabled={submitting}>
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              form={ROLE_FORM_ID}
              className="hub-btn primary"
              disabled={submitting}
            >
              {editingRole ? t('eeRbac.roles.form.save') : t('eeRbac.roles.form.create')}
            </button>
          </>
        }
      >
        <form id={ROLE_FORM_ID} onSubmit={handleSave} className="space-y-4">
          {formError && (
            <div className="hub-card px-3 py-2 text-sm" style={FORM_ERROR_STYLE}>
              {formError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="ee-rbac-role-slug"
                className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
              >
                {t('eeRbac.roles.form.slug')}
              </label>
              <input
                id="ee-rbac-role-slug"
                type="text"
                value={slug}
                disabled={Boolean(editingRole)}
                onChange={(event) => setSlug(event.target.value)}
                placeholder={t('eeRbac.roles.form.slugPlaceholder')}
                className="hub-input disabled:opacity-60"
                required={!editingRole}
              />
              {!editingRole && (
                <p className="mt-1 text-[11px] text-[var(--hub-ink-3)]">
                  {t('eeRbac.roles.form.slugHelp')}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="ee-rbac-role-name"
                className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
              >
                {t('eeRbac.roles.form.name')}
              </label>
              <input
                id="ee-rbac-role-name"
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('eeRbac.roles.form.namePlaceholder')}
                className="hub-input"
                required
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="ee-rbac-role-description"
              className="mb-1 block text-xs font-medium text-[var(--hub-ink-2)]"
            >
              {t('eeRbac.roles.form.description')}
            </label>
            <input
              id="ee-rbac-role-description"
              type="text"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={t('eeRbac.roles.form.descriptionPlaceholder')}
              className="hub-input"
            />
          </div>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--hub-ink-2)]">
                {t('eeRbac.roles.form.permissions')} (
                {t('eeRbac.permissions.selectedCount', {
                  count: selectedPermissions.size,
                })}
                )
              </span>
              <span className="text-[11px] text-[var(--hub-ink-3)]">
                {t('eeRbac.roles.form.dependencyHint')}
              </span>
            </div>

            {!catalog ? (
              <p className="text-xs text-[var(--hub-ink-3)]">
                {t('eeRbac.roles.form.catalogUnavailable')}
              </p>
            ) : (
              <div className="space-y-3">
                {catalog.modules.map((module) => (
                  <div
                    key={module.id}
                    className="rounded-md border border-[var(--hub-line)] p-3"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[var(--hub-ink)]">
                        {t(moduleLabelKey(module.id))}
                      </span>
                      <div className="flex items-center gap-3 text-[11px]">
                        <button
                          type="button"
                          onClick={() => selectModule(module.actions)}
                          className="text-[var(--hub-accent)] hover:underline"
                        >
                          {t('eeRbac.permissions.selectAll')}
                        </button>
                        <button
                          type="button"
                          onClick={() => clearModule(module.actions)}
                          className="text-[var(--hub-ink-3)] hover:underline"
                        >
                          {t('eeRbac.permissions.clearAll')}
                        </button>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {module.actions.map((action) => (
                        <label
                          key={action}
                          className="flex cursor-pointer items-start gap-2 rounded px-1 py-1 hover:bg-[var(--hub-surface-hover)]"
                        >
                          <input
                            type="checkbox"
                            checked={selectedPermissions.has(action)}
                            onChange={() => togglePermission(action)}
                            className="mt-0.5"
                          />
                          <span className="min-w-0">
                            <span className="block truncate font-mono text-[11px] text-[var(--hub-ink-3)]">
                              {action}
                            </span>
                            <span className="block text-xs text-[var(--hub-ink-2)]">
                              {t(permissionLabelKey(action))}
                            </span>
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </form>
      </Modal>

      <RoleDetailModal
        role={detailRole}
        catalog={catalog}
        members={detailRole ? (membersByRoleId.get(detailRole.id) ?? []) : []}
        onClose={() => setDetailRole(null)}
        onDuplicate={openDuplicateModal}
      />

      <ConfirmDialog
        isOpen={Boolean(deletingRole)}
        onClose={() => {
          if (!deleting) setDeletingRole(null);
        }}
        onConfirm={handleConfirmDelete}
        title={t('eeRbac.roles.deleteConfirmTitle')}
        message={t('eeRbac.roles.deleteConfirmMessage', {
          name: deletingRole?.name ?? '',
          slug: deletingRole?.slug ?? '',
        })}
        confirmText={t('eeRbac.roles.deleteButton')}
        confirmDisabled={deleting}
        variant="danger"
      />
    </div>
  );
};
