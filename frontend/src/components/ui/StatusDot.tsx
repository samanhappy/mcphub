import React from 'react';
import { useTranslation } from 'react-i18next';
import type { ServerStatus } from '@/types';
import { cn } from '@/utils/cn';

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
  onClick?: (e: React.MouseEvent) => void;
}

export const AuthorizationStateBadge: React.FC<AuthorizationStateBadgeProps> = ({
  authorizationState,
  onClick,
}) => {
  const { t } = useTranslation();
  return (
    <span
      className={cn(
        'hub-status',
        AUTH_STATE_TO_KIND[authorizationState],
        'text-[11px]',
        onClick ? 'cursor-pointer hover:opacity-80' : '',
      )}
      title={t('status.authStateHint')}
      onClick={onClick}
    >
      <span aria-hidden>{AUTH_STATE_TO_MARK[authorizationState]}</span>
      <span className="hub-status-label">{t(AUTH_STATE_TO_KEY[authorizationState])}</span>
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
  className?: string;
}

export const ServerStatusDot: React.FC<ServerStatusDotProps> = ({
  status,
  enabled,
  startOnDemand,
  requestScoped,
  onAuthClick,
  authorizationState,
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
  // The auth badge is clickable for managers when the state is not verified or
  // was rejected: starting an authorization for a connected server must not
  // require disconnecting it first (#1801).
  const badgeClickable =
    !isOAuth && onAuthClick && (authorizationState === 'unknown' || authorizationState === 'unauthorized');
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
          onClick={badgeClickable ? onAuthClick : undefined}
        />
      )}
    </span>
  );
};
