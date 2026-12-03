import { getActivityDao, isActivityLoggingEnabled } from '../dao/DaoFactory.js';
import { IActivity, ActivityStatus, ToolPolicyAudit } from '../types/index.js';
import { stringifyWithoutRedaction, sanitizeStringForLogging } from '../utils/serialization.js';
import { getCachedSystemConfig } from '../utils/systemConfigCache.js';
import { logger } from '../utils/logger.js';
import { UserContextService } from './userContextService.js';

const PAYLOAD_OMITTED = JSON.stringify({
  _omitted: true,
  _reason: 'activityLog.storeToolPayload is disabled',
});
const STAGING_PAYLOAD_OMITTED = '[staged payload omitted]';
const CREDENTIAL_TEMPLATE_PAYLOAD_OMITTED = JSON.stringify({
  _omitted: true,
  _reason: 'activityLog payload storage is disabled by security policy',
});
const CREDENTIAL_TEMPLATE_ERROR = 'Credential-templated server tool call failed';
const REQUEST_SCOPED_CREDENTIAL_ERROR = 'Request-scoped server tool call failed';

/**
 * Service for logging tool call activities
 * Only logs when in database mode
 */
export class ActivityLoggingService {
  private static instance: ActivityLoggingService;

  public static getInstance(): ActivityLoggingService {
    if (!ActivityLoggingService.instance) {
      ActivityLoggingService.instance = new ActivityLoggingService();
    }
    return ActivityLoggingService.instance;
  }

  private constructor() {
    // Private constructor for singleton
  }

  /**
   * Check if activity logging is available
   */
  isEnabled(): boolean {
    return isActivityLoggingEnabled();
  }

  /**
   * Log a tool call activity
   */
  async logToolCall(params: {
    policy?: ToolPolicyAudit;
    server: string;
    tool: string;
    duration: number;
    status: ActivityStatus;
    input?: any;
    output?: any;
    group?: string;
    username?: string;
    keyId?: string;
    keyName?: string;
    sourceIp?: string;
    errorMessage?: string;
    hasCredentialTemplate?: boolean;
    /** The upstream was called with a credential minted for this request alone. */
    requestScoped?: boolean;
    /**
     * Staged calls carry `mcpfile://` refs and absolute staging paths. The ref
     * is a capability for the hub's download endpoint, so the payload is never
     * stored even when `storeToolPayload` is on.
     */
    suppressPayload?: boolean;
  }): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }

    const activityDao = getActivityDao();
    if (!activityDao) {
      return;
    }

    try {
      // Credential-protected calls are metadata-only because upstream responses can echo or
      // transform secrets in ways field-level redaction cannot reliably detect.
      const hasSensitiveCredentials = params.hasCredentialTemplate || params.requestScoped;
      const storePayload =
        this.shouldStoreToolPayload() &&
        !hasSensitiveCredentials &&
        params.suppressPayload !== true;
      const omittedPayload = hasSensitiveCredentials
        ? CREDENTIAL_TEMPLATE_PAYLOAD_OMITTED
        : params.suppressPayload === true
          ? STAGING_PAYLOAD_OMITTED
          : PAYLOAD_OMITTED;
      const errorMessage = params.errorMessage
        ? params.requestScoped
          ? REQUEST_SCOPED_CREDENTIAL_ERROR
          : params.hasCredentialTemplate
            ? CREDENTIAL_TEMPLATE_ERROR
            : sanitizeStringForLogging(params.errorMessage)
        : undefined;
      const activity: Omit<IActivity, 'id'> & { ownerId?: string } = {
        policy: params.policy,
        timestamp: new Date(),
        server: params.server,
        tool: params.tool,
        duration: params.duration,
        status: params.status,
        input: this.serializePayload(params.input, storePayload, omittedPayload),
        output: this.serializePayload(params.output, storePayload, omittedPayload),
        group: params.group,
        username: params.username,
        ownerId: UserContextService.getInstance().getCurrentUser()?.id,
        keyId: params.keyId,
        keyName: params.keyName,
        sourceIp: params.sourceIp,
        errorMessage,
      };

      await activityDao.create(activity);
    } catch (error) {
      // Don't let logging failures affect the main flow
      logger.error('Failed to log activity:', error);
    }
  }

  /**
   * Whether to persist full tool call payloads. Defaults to true; deployments
   * that treat tool arguments as sensitive can opt out via system config.
   */
  private shouldStoreToolPayload(): boolean {
    return getCachedSystemConfig()?.activityLog?.storeToolPayload !== false;
  }

  /**
   * Serialize a tool call payload for storage.
   *
   * Payloads are stored verbatim (no field-level redaction): heuristic
   * redaction corrupts the audit record on false positives and gives false
   * assurance on false negatives, so the decision is whether to store at all.
   */
  private serializePayload(
    payload: any,
    storePayload: boolean,
    omittedPayload: string,
  ): string | undefined {
    if (payload === undefined || payload === null) {
      return undefined;
    }
    if (!storePayload) {
      return omittedPayload;
    }
    return this.safeStringify(payload);
  }

  /**
   * Stringify an object without redaction, handling circular references and
   * capping the stored size.
   */
  private safeStringify(obj: any): string {
    try {
      // Limit the size of the stringified data
      const str = stringifyWithoutRedaction(obj, 2);
      // Limit to 100KB
      if (str.length > 100000) {
        return JSON.stringify({
          _truncated: true,
          _message: 'Data too large to store',
          _originalLength: str.length,
        });
      }
      return str;
    } catch (_error) {
      return JSON.stringify({
        _error: 'Failed to stringify data',
        _type: typeof obj,
      });
    }
  }
}

/**
 * Convenience function to get the activity logging service instance
 */
export function getActivityLoggingService(): ActivityLoggingService {
  return ActivityLoggingService.getInstance();
}
