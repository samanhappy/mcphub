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
    return (
      <StatusDot kind="muted" label={t('server.disable') || 'Disabled'} className={className} />
    );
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
        title={t(
          'status.sleepingDescription',
          'On-demand server — will start automatically when a tool is called',
        )}
        className={className}
      />
    );
  }
  const required = status === 'oauth_required';
  const rejected = authorizationState === 'unauthorized';
  const missing = authorizationState === 'unknown' && !hasStoredCredentials;
  const showAction = onAuthClick && (required || (status === 'connected' && (missing || rejected)));

  if (!showAction) {
    const needsAuth = required || (status === 'connected' && rejected);
    return (
      <StatusDot
        kind={needsAuth ? 'warn' : STATUS_TO_KIND[status]}
        label={t(needsAuth ? 'status.oauthRequired' : STATUS_TO_KEY[status])}
        className={className}
      />
    );
  }

  return (
    <span
      className={cn(
        'inline-flex flex-wrap items-center gap-x-2 gap-y-1 max-w-full min-w-0',
        className,
      )}
    >
      {!required && !rejected && <StatusDot kind="ok" label={t('status.online')} />}
      <button
        type="button"
        className="hub-status warn hub-authorization-action"
        title={t(rejected ? 'status.authUnauthorizedHint' : 'status.clickToAuthorize')}
        onClick={onAuthClick}
      >
        {(required || rejected) && <span className="hub-dot" />}
        <span className="hub-status-label">
          {t(rejected ? 'status.reauthorize' : 'status.authorize')}
        </span>
        <span aria-hidden>↗</span>
      </button>
    </span>
  );
};
