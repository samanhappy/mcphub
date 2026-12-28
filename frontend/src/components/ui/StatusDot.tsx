import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ServerStatus } from '@/types';
import { cn } from '../../utils/cn';

export type DotKind = 'ok' | 'warn' | 'err' | 'muted';

const STATUS_TO_KIND: Record<ServerStatus, DotKind> = {
  connected: 'ok',
  connecting: 'warn',
  oauth_required: 'warn',
  disconnected: 'err',
};

const STATUS_TO_KEY: Record<ServerStatus, string> = {
  connected: 'status.online',
  connecting: 'status.connecting',
  oauth_required: 'status.oauthRequired',
  disconnected: 'status.offline',
};

interface StatusDotProps {
  kind: DotKind;
  label?: React.ReactNode;
  className?: string;
  onClick?: (e: React.MouseEvent) => void;
  title?: string;
}

export const StatusDot: React.FC<StatusDotProps> = ({ kind, label, className, onClick, title }) => (
  <span
    className={cn('hub-status', kind, onClick ? 'cursor-pointer hover:opacity-80' : '', className)}
    onClick={onClick}
    title={title}
  >
    <span className="hub-dot" />
    {label != null && <span className="hub-status-label">{label}</span>}
  </span>
);

export type AuthorizationState = 'authorized' | 'unauthorized' | 'unknown';

const AUTH_STATE_TO_KIND: Record<AuthorizationState, DotKind> = {
  authorized: 'ok',
  unauthorized: 'err',
  unknown: 'warn',
};

const AUTH_STATE_TO_KEY: Record<AuthorizationState, string> = {
  authorized: 'status.authVerified',
  unauthorized: 'status.authUnauthorized',
  unknown: 'status.authUnverified',
};

const AUTH_STATE_TO_MARK: Record<AuthorizationState, string> = {
  authorized: '✓',
  unauthorized: '✕',
  unknown: '?',
};

interface AuthorizationStateBadgeProps {
  authorizationState: AuthorizationState;
  hasStoredCredentials?: boolean;
  onClick?: (e: React.MouseEvent) => void;
}

export const AuthorizationStateBadge: React.FC<AuthorizationStateBadgeProps> = ({
  authorizationState,
  hasStoredCredentials,
  onClick,
}) => {
  const { t } = useTranslation();
  const kind =
    authorizationState === 'unknown' && hasStoredCredentials
      ? 'muted'
      : AUTH_STATE_TO_KIND[authorizationState];
  const hintKey =
    authorizationState === 'unknown'
      ? hasStoredCredentials
        ? 'status.authUnverifiedWithCredentialsHint'
        : 'status.authUnverifiedWithoutCredentialsHint'
      : authorizationState === 'authorized'
        ? 'status.authVerifiedHint'
        : 'status.authUnauthorizedHint';
  const actionHandler =
    authorizationState === 'unknown' && hasStoredCredentials ? undefined : onClick;
  const content = (
    <>
      <span aria-hidden>{AUTH_STATE_TO_MARK[authorizationState]}</span>
      <span className="hub-status-label">{t(AUTH_STATE_TO_KEY[authorizationState])}</span>
      {actionHandler && <span aria-hidden>↗</span>}
    </>
  );
  const className = cn(
    'hub-status',
    kind,
    'text-[11px]',
    actionHandler && 'hub-authorization-action',
  );

  if (actionHandler) {
    return (
      <button type="button" className={className} title={t(hintKey)} onClick={actionHandler}>
        {content}
      </button>
    );
  }

  return (
    <span className={className} title={t(hintKey)}>
      {content}
    </span>
  );
};

interface ServerStatusDotProps {
  status: ServerStatus;
  enabled?: boolean;
  startOnDemand?: boolean;
  requestScoped?: boolean;
  onAuthClick?: (e: React.MouseEvent) => void;
  authorizationState?: AuthorizationState;
  hasStoredCredentials?: boolean;
  className?: string;
}

export const ServerStatusDot: React.FC<ServerStatusDotProps> = ({
  status,
  enabled,
  startOnDemand,
  requestScoped,
  onAuthClick,
  authorizationState,
  hasStoredCredentials,
  className,
}) => {
  const { t } = useTranslation();
  if (enabled === false) {
    return <StatusDot kind="muted" label={t('server.disable') || 'Disabled'} className={className} />;
  }
  if (requestScoped) {
    return <StatusDot kind="muted" label={t('status.requestScoped')} className={className} />;
  }
  // On-demand servers that are disconnected are "sleeping", not offline
  if (startOnDemand && status === 'disconnected') {
    return (
      <StatusDot
        kind="muted"
        label={
          <>
            <span aria-hidden>💤</span>
            <span>{t('status.sleeping', 'Sleeping')}</span>
          </>
        }
        title={t('status.sleepingDescription', 'On-demand server — will start automatically when a tool is called')}
        className={className}
      />
    );
  }
  const kind = STATUS_TO_KIND[status] ?? 'muted';
  const isOAuth = status === 'oauth_required';
  // Stored credentials make unknown a neutral status; only missing credentials
  // or rejected authorization need a visible authorization action.
  const badgeClickable =
    !isOAuth &&
    onAuthClick &&
    (authorizationState === 'unauthorized' ||
      (authorizationState === 'unknown' && !hasStoredCredentials));
  return (
    <span className={cn('inline-flex flex-col items-start gap-0.5 max-w-full min-w-0', className)}>
      <StatusDot
        kind={kind}
        label={
          <>
            {isOAuth && <span aria-hidden>🔐</span>}
            <span>{t(STATUS_TO_KEY[status] || status)}</span>
          </>
        }
        onClick={isOAuth && onAuthClick ? onAuthClick : undefined}
        title={isOAuth ? t('status.clickToAuthorize') : undefined}
        className={className}
      />
      {authorizationState && (
        <AuthorizationStateBadge
          authorizationState={authorizationState}
          hasStoredCredentials={hasStoredCredentials}
          onClick={badgeClickable ? onAuthClick : undefined}
        />
      )}
    </span>
  );
};
