import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, ShieldAlert } from 'lucide-react';
import { StatusDot } from '../../components/ui/StatusDot';
import { Modal } from './Modal';
import {
  ADMINISTRATOR_ROLE_SLUG,
  groupPermissionsByModule,
  moduleLabelKey,
  permissionLabelKey,
  resolveRoleDescription,
  resolveRoleName,
  type EeAssignmentRecord,
  type EeRoleRecord,
  type RbacCatalog,
} from './types';

interface RoleDetailModalProps {
  role: EeRoleRecord | null;
  catalog: RbacCatalog | null;
  members: readonly EeAssignmentRecord[];
  onClose: () => void;
  onDuplicate: (role: EeRoleRecord) => void;
}

/**
 * Read-only view of one role: its permissions grouped along the catalog modules
 * with their localized labels, and the users holding it. The table only has room
 * for a module summary, so the full list lives here.
 */
export const RoleDetailModal: React.FC<RoleDetailModalProps> = ({
  role,
  catalog,
  members,
  onClose,
  onDuplicate,
}) => {
  const { t } = useTranslation();

  const groups = useMemo(
    () => (role && catalog ? groupPermissionsByModule(role.permissions, catalog.modules) : []),
    [role, catalog],
  );

  if (!role) {
    return null;
  }

  const isAdministrator = role.isBuiltin && role.slug === ADMINISTRATOR_ROLE_SLUG;
  const description = resolveRoleDescription(role, t);

  return (
    <Modal
      open
      title={resolveRoleName(role, t)}
      onClose={onClose}
      maxWidthClass="max-w-2xl"
      footer={
        <>
          <button type="button" className="hub-btn" onClick={onClose}>
            {t('common.close')}
          </button>
          <button type="button" className="hub-btn primary" onClick={() => onDuplicate(role)}>
            <Copy size={13} aria-hidden="true" />
            {t('eeRbac.roles.duplicateButton')}
          </button>
        </>
      }
    >
      <div className="space-y-5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="hub-mono text-xs text-[var(--hub-ink-3)]">{role.slug}</span>
            <span className={`hub-tag${role.isBuiltin ? '' : ' accent'}`}>
              {role.isBuiltin ? t('eeRbac.roles.builtinBadge') : t('eeRbac.roles.customBadge')}
            </span>
            <span className="hub-tag">
              {t('eeRbac.permissions.actionCount', { count: role.permissions.length })}
            </span>
          </div>
          {description && <p className="text-xs text-[var(--hub-ink-2)]">{description}</p>}
        </div>

        {isAdministrator && (
          <div className="flex items-start gap-2 rounded-md border border-[var(--hub-line)] bg-[var(--hub-bg-2)] px-3 py-2">
            <ShieldAlert size={14} className="mt-0.5 shrink-0 text-[var(--hub-ink-3)]" aria-hidden="true" />
            <p className="text-xs text-[var(--hub-ink-2)]">
              {t('eeRbac.roles.detailsProtectedNote')}
            </p>
          </div>
        )}

        <section className="space-y-2">
          <h4 className="hub-sect">{t('eeRbac.roles.detailsPermissions')}</h4>
          {groups.length === 0 ? (
            <p className="text-xs text-[var(--hub-ink-3)]">{t('eeRbac.roles.emptyPermissions')}</p>
          ) : (
            <div className="space-y-3">
              {groups.map((group) => (
                <div key={group.id} className="rounded-md border border-[var(--hub-line)] p-3">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--hub-ink)]">
                      {t(moduleLabelKey(group.id))}
                    </span>
                    <span className="hub-num text-[11px] text-[var(--hub-ink-3)]">
                      {t('eeRbac.permissions.actionCount', { count: group.actions.length })}
                    </span>
                  </div>
                  <ul className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
                    {group.actions.map((action) => (
                      <li key={action} className="min-w-0">
                        <span className="block truncate font-mono text-[11px] text-[var(--hub-ink-3)]">
                          {action}
                        </span>
                        <span className="block text-xs text-[var(--hub-ink-2)]">
                          {t(permissionLabelKey(action))}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="space-y-2">
          <h4 className="hub-sect">
            {t('eeRbac.roles.detailsMembers')} ({members.length})
          </h4>
          {members.length === 0 ? (
            <p className="text-xs text-[var(--hub-ink-3)]">{t('eeRbac.roles.detailsNoMembers')}</p>
          ) : (
            <ul className="flex flex-wrap gap-x-4 gap-y-1.5">
              {members.map((member) => (
                <li key={member.userId}>
                  <StatusDot
                    kind={member.disabled ? 'muted' : 'ok'}
                    label={member.username}
                    title={
                      member.disabled
                        ? t('eeRbac.roles.detailsMemberDisabled')
                        : t('eeRbac.roles.detailsMemberEnabled')
                    }
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Modal>
  );
};

export default RoleDetailModal;
