import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, ShieldAlert, X } from 'lucide-react';
import AppLoading from '../../components/ui/AppLoading';
import { RolesTab } from './RolesTab';
import {
  getRbacCatalog,
  getRbacStatus,
  listAssignments,
  listRoles,
  resolveRbacErrorMessage,
} from './api';
import type {
  EeAssignmentRecord,
  EeRoleRecord,
  RbacCatalog,
  RbacStatus,
} from './types';

const ERROR_STYLE: React.CSSProperties = {
  borderColor: 'oklch(0.85 0.1 25)',
  background: 'oklch(0.97 0.03 25)',
  color: 'oklch(0.4 0.18 25)',
};

const RbacPage: React.FC = () => {
  const { t } = useTranslation();

  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<RbacCatalog | null>(null);
  const [status, setStatus] = useState<RbacStatus | null>(null);
  const [roles, setRoles] = useState<EeRoleRecord[]>([]);
  const [assignments, setAssignments] = useState<EeAssignmentRecord[]>([]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setUnavailable(false);
    setForbidden(false);
    setError(null);

    try {
      const [catalogRes, statusRes, rolesRes, assignmentsRes] = await Promise.all([
        getRbacCatalog(),
        getRbacStatus(),
        listRoles(),
        listAssignments(),
      ]);
      const responses = [catalogRes, statusRes, rolesRes, assignmentsRes];

      if (responses.some((response) => response.status === 403)) {
        setForbidden(true);
        return;
      }
      if (
        responses.some(
          (response) =>
            response.code === 'unavailable' || response.code === 'database-unavailable',
        )
      ) {
        setUnavailable(true);
        return;
      }

      if (catalogRes.success && catalogRes.data) {
        setCatalog(catalogRes.data);
      } else {
        setCatalog(null);
        setError(resolveRbacErrorMessage(catalogRes, t));
      }

      if (statusRes.success && statusRes.data) {
        setStatus(statusRes.data);
      } else {
        setStatus(null);
        setError((current) => current ?? resolveRbacErrorMessage(statusRes, t));
      }

      if (rolesRes.success && Array.isArray(rolesRes.data)) {
        setRoles(rolesRes.data);
      } else {
        setRoles([]);
        setError((current) => current ?? resolveRbacErrorMessage(rolesRes, t));
      }

      if (assignmentsRes.success && Array.isArray(assignmentsRes.data)) {
        setAssignments(assignmentsRes.data);
      } else {
        setAssignments([]);
        setError((current) => current ?? resolveRbacErrorMessage(assignmentsRes, t));
      }
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const membersByRoleId = useMemo(() => {
    const map = new Map<string, EeAssignmentRecord[]>();
    for (const assignment of assignments) {
      if (!assignment.roleId) continue;
      const holders = map.get(assignment.roleId);
      if (holders) {
        holders.push(assignment);
      } else {
        map.set(assignment.roleId, [assignment]);
      }
    }
    return map;
  }, [assignments]);

  const usernameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const assignment of assignments) {
      map.set(assignment.userId, assignment.username);
    }
    return map;
  }, [assignments]);

  if (loading && !status && roles.length === 0 && !unavailable && !forbidden) {
    return <AppLoading />;
  }

  if (forbidden || unavailable) {
    return (
      <div className="space-y-4">
        <h1 className="hub-h1">{t('eeRbac.navTitle')}</h1>
        <div className="hub-card flex items-start gap-3 p-6">
          <ShieldAlert
            size={20}
            className="mt-0.5 shrink-0 text-[var(--hub-ink-3)]"
            aria-hidden="true"
          />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-[var(--hub-ink)]">
              {forbidden
                ? t('eeRbac.forbiddenTitle')
                : t('eeRbac.unavailableTitle')}
            </h2>
            <p className="text-sm text-[var(--hub-ink-2)]">
              {forbidden
                ? t('eeRbac.forbiddenDescription')
                : t('eeRbac.unavailableDescription')}
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <h1 className="hub-h1">{t('eeRbac.navTitle')}</h1>

        <button
          type="button"
          className="hub-btn"
          onClick={() => void loadData()}
          disabled={loading}
        >
          <RefreshCw
            size={14}
            className={loading ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
          {t('eeRbac.refresh')}
        </button>
      </header>

      {error && (
        <div
          className="hub-card flex items-center justify-between gap-3 px-4 py-2.5 text-sm"
          style={ERROR_STYLE}
        >
          <span className="truncate">{error}</span>
          <button
            type="button"
            className="hub-icon-btn sm"
            onClick={() => setError(null)}
            aria-label={t('common.close')}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      <RolesTab
        roles={roles}
        catalog={catalog}
        membersByRoleId={membersByRoleId}
        usernameById={usernameById}
        onChanged={loadData}
      />
    </div>
  );
};

export default RbacPage;
