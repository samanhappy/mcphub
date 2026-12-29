import { useState, useCallback, useRef, useEffect, useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { RouteValidationStatus, Tool } from '../../types';
import {
  ChevronDown,
  ChevronRight,
  Play,
  Loader,
  Edit,
  Check,
  Copy,
} from '../../components/icons/LucideIcons';
import { X } from 'lucide-react';
import {
  callTool,
  ToolCallResult,
  updateToolDescription,
  resetToolDescription,
  updateToolHiddenParams,
  updateToolResultCompression,
  updateToolTags,
} from '../../services/toolService';
import { useRuntimeSettings } from '../../hooks/useSettingsData';
import { useToast } from '../../contexts/ToastContext';
import { Select } from './Select';
import { Switch } from './ToggleGroup';
import DynamicForm from './DynamicForm';
import ToolResult from './ToolResult';
import ResetDescriptionButton from './ResetDescriptionButton';
import ToolFileStagingEditor from './ToolFileStagingEditor';
import { formatTokens } from '../../utils/contextCost';
import { getToolDescriptionInfo } from '../../utils/toolDescription';
import { nextHiddenParams } from '../../utils/hiddenParams';
import { getInitialRouteKey } from '../../utils/routeMembers';
import { isTagCommitKey, normalizeTags, SERVER_TAG_MAX_LENGTH, tagKey } from '../../utils/serverTags';
import { addToolTag, removeToolTag } from '../../utils/toolTags';
import type { StagingAdapterValue } from '../../utils/fileStaging';
import { upstreamToolName } from '../../utils/toolChanges';

interface ToolCardProps {
  server: string;
  tool: Tool;
  /** Present on route servers: test runs have to name a member. */
  routeStatus?: RouteValidationStatus;
  serverTags?: string[];
  /** Discovered since the user last acknowledged this server's tools (#1496). */
  isNew?: boolean;
  readOnly?: boolean;
  isStdioServer?: boolean;
  serverHasStagingAdapter?: boolean;
  serverStagingAdapter?: StagingAdapterValue | undefined;
  onConfigureServerStaging?: () => void;
  onToggle?: (toolName: string, enabled: boolean) => void;
  onDescriptionUpdate?: (
    toolName: string,
    description: string,
    options?: { restored?: boolean },
  ) => void;
  onTagsUpdate?: (toolName: string, tags: string[]) => void;
  onFileStagingUpdate?: () => void;
  cost?: number;
}

// Helper to check for "empty" values
function isEmptyValue(value: any): boolean {
  if (value == null) return true; // null or undefined
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

const ToolCard = ({
  tool,
  server,
  routeStatus,
  serverTags = [],
  isNew = false,
  readOnly = false,
  isStdioServer = false,
  serverHasStagingAdapter = false,
  serverStagingAdapter,
  onConfigureServerStaging,
  onToggle,
  onDescriptionUpdate,
  onTagsUpdate,
  onFileStagingUpdate,
  cost,
}: ToolCardProps) => {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { nameSeparator } = useRuntimeSettings();
  const [isExpanded, setIsExpanded] = useState(false);
  const [showRunForm, setShowRunForm] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [result, setResult] = useState<ToolCallResult | null>(null);
  const routeSelectId = useId();
  const [selectedRoute, setSelectedRoute] = useState('');
  const [resultRoute, setResultRoute] = useState('');
  // A re-check can disable the chosen member while the form is open.
  const routeKey = routeStatus?.members.some(
    (member) => member.synonym === selectedRoute && member.status === 'ok',
  )
    ? selectedRoute
    : getInitialRouteKey(routeStatus);
  const [isEditingDescription, setIsEditingDescription] = useState(false);
  const [isResettingDescription, setIsResettingDescription] = useState(false);
  const [customDescription, setCustomDescription] = useState(tool.description || '');
  const descriptionInputRef = useRef<HTMLInputElement>(null);
  const descriptionTextRef = useRef<HTMLSpanElement>(null);
  const [textWidth, setTextWidth] = useState<number>(0);
  const [copiedToolName, setCopiedToolName] = useState(false);
  const [hiddenParams, setHiddenParams] = useState<string[]>(tool.hiddenParams || []);
  const [isSavingHiddenParams, setIsSavingHiddenParams] = useState(false);
  const compressionId = useId();
  const [skipCompression, setSkipCompression] = useState(tool.disableResultCompression === true);
  const [isSavingCompression, setIsSavingCompression] = useState(false);
  const tagInputId = useId();
  const [toolTags, setToolTags] = useState<string[]>(() => normalizeTags(tool.tags));
  const [tagDraft, setTagDraft] = useState('');
  const [isSavingTags, setIsSavingTags] = useState(false);

  // Focus the input when editing mode is activated
  useEffect(() => {
    if (isEditingDescription && descriptionInputRef.current) {
      descriptionInputRef.current.focus();
      // Set input width to match text width
      if (textWidth > 0) {
        descriptionInputRef.current.style.width = `${textWidth + 20}px`; // Add some padding
      }
    }
  }, [isEditingDescription, textWidth]);

  // Measure text width when not editing
  useEffect(() => {
    if (!isEditingDescription && descriptionTextRef.current) {
      setTextWidth(descriptionTextRef.current.offsetWidth);
    }
  }, [isEditingDescription, customDescription]);

  useEffect(() => {
    setCustomDescription(tool.description || '');
  }, [tool.description]);

  useEffect(() => {
    setHiddenParams(tool.hiddenParams || []);
  }, [tool.hiddenParams]);

  useEffect(() => {
    setSkipCompression(tool.disableResultCompression === true);
  }, [server, tool.name, tool.disableResultCompression]);

  useEffect(() => {
    setToolTags(normalizeTags(tool.tags));
  }, [server, tool.name, tool.tags]);

  const normalizedServerTags = normalizeTags(serverTags);
  const serverTagKeys = new Set(normalizedServerTags.map((tag) => tagKey(tag)));

  const persistToolTags = async (nextTags: string[], previousTags: string[]) => {
    setToolTags(nextTags);
    setIsSavingTags(true);
    try {
      const saveResult = await updateToolTags(server, tool.name, nextTags);
      if (saveResult.success) {
        const saved = normalizeTags(saveResult.tags ?? nextTags);
        setToolTags(saved);
        onTagsUpdate?.(tool.name, saved);
      } else {
        setToolTags(previousTags);
        showToast(saveResult.error || t('tool.tagsSaveFailed'), 'error');
      }
    } catch (error) {
      console.error('Error updating tool tags', error);
      setToolTags(previousTags);
      showToast(t('tool.tagsSaveFailed'), 'error');
    } finally {
      setIsSavingTags(false);
    }
  };

  const handleAddToolTag = async (rawInput: string) => {
    if (readOnly || isSavingTags) return;
    const outcome = addToolTag(toolTags, normalizedServerTags, rawInput);
    if (outcome.status === 'empty') {
      setTagDraft('');
      return;
    }
    if (outcome.status === 'too_long') {
      showToast(t('tool.tagTooLong', { max: SERVER_TAG_MAX_LENGTH }), 'error');
      return;
    }
    if (outcome.status === 'inherited') {
      showToast(t('tool.tagAlreadyInherited', { tag: outcome.tag }), 'info');
      setTagDraft('');
      return;
    }
    if (outcome.status === 'duplicate') {
      setTagDraft('');
      return;
    }
    setTagDraft('');
    if (outcome.skippedInherited.length > 0) {
      showToast(t('tool.tagAlreadyInherited', { tag: outcome.skippedInherited[0] }), 'info');
    }
    await persistToolTags(outcome.tags, toolTags);
  };

  const handleRemoveToolTag = async (tagToRemove: string) => {
    if (readOnly || isSavingTags) return;
    const nextTags = removeToolTag(toolTags, tagToRemove);
    await persistToolTags(nextTags, toolTags);
  };

  const handleTagInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const isComposing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (isTagCommitKey(event.key, isComposing)) {
      event.preventDefault();
      void handleAddToolTag(tagDraft);
    }
  };

  const handleTagInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const next = event.target.value;
    const isComposing = (event.nativeEvent as InputEvent).isComposing === true;
    if (!isComposing && next.includes(',')) {
      void handleAddToolTag(next);
    } else {
      setTagDraft(next);
    }
  };

  const handleCompressionChange = async (disabled: boolean) => {
    setIsSavingCompression(true);
    try {
      const result = await updateToolResultCompression(server, tool.name, disabled);
      if (result.success) {
        setSkipCompression(disabled);
      } else {
        showToast(result.message || t('tool.resultCompressionSaveFailed'), 'error');
      }
    } finally {
      setIsSavingCompression(false);
    }
  };

  const schemaProperties = Object.keys(tool.inputSchema?.properties || {});
  const requiredParams: string[] = Array.isArray(tool.inputSchema?.required)
    ? tool.inputSchema.required
    : [];

  const handleParamVisibilityChange = async (param: string, visible: boolean) => {
    if (readOnly) return;
    const next = nextHiddenParams(hiddenParams, param, visible, schemaProperties, requiredParams);
    setIsSavingHiddenParams(true);
    try {
      const result = await updateToolHiddenParams(server, tool.name, next);
      if (result.success) {
        setHiddenParams(result.hiddenParams ?? next);
      } else {
        showToast(result.error || t('tool.hiddenParamsFailed'), 'error');
      }
    } finally {
      setIsSavingHiddenParams(false);
    }
  };

  const toolDisplayName = tool.name.replace(server + nameSeparator, '');
  const descriptionInfo = getToolDescriptionInfo(tool, t('tool.noDescription'));
  const defaultDescriptionTooltip = descriptionInfo.hasDescriptionOverride
    ? t('tool.defaultDescriptionTooltip', {
        description: descriptionInfo.defaultDescription,
      })
    : undefined;

  // Generate a unique key for localStorage based on tool name and server
  const getStorageKey = useCallback(() => {
    return `mcphub_tool_form_${server ? `${server}_` : ''}${tool.name}`;
  }, [tool.name, server]);

  // Clear form data from localStorage
  const clearStoredFormData = useCallback(() => {
    localStorage.removeItem(getStorageKey());
  }, [getStorageKey]);

  const handleToggle = (enabled: boolean) => {
    if (!readOnly && onToggle) {
      onToggle(tool.name, enabled);
    }
  };

  const handleDescriptionEdit = () => {
    if (readOnly) return;
    setIsEditingDescription(true);
  };

  const handleDescriptionSave = async () => {
    if (readOnly) return;
    try {
      const result = await updateToolDescription(server, tool.name, customDescription);
      if (result.success) {
        setIsEditingDescription(false);
        if (onDescriptionUpdate) {
          onDescriptionUpdate(tool.name, customDescription);
        }
      } else {
        // Revert on error
        setCustomDescription(tool.description || '');
        console.error('Failed to update tool description:', result.error);
      }
    } catch (error) {
      console.error('Error updating tool description:', error);
      setCustomDescription(tool.description || '');
      setIsEditingDescription(false);
    }
  };

  const handleDescriptionChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setCustomDescription(e.target.value);
  };

  const handleDescriptionReset = async () => {
    if (readOnly) return;
    setIsResettingDescription(true);

    try {
      const result = await resetToolDescription(server, tool.name);
      if (result.success) {
        const restoredDescription = result.description || '';
        setCustomDescription(restoredDescription);
        setIsEditingDescription(false);
        onDescriptionUpdate?.(tool.name, restoredDescription, { restored: true });
      } else {
        showToast(result.error || t('tool.restoreDefaultFailed'), 'error');
      }
    } catch (error) {
      console.error('Error resetting tool description:', error);
      showToast(t('tool.restoreDefaultFailed'), 'error');
    } finally {
      setIsResettingDescription(false);
    }
  };

  const handleDescriptionKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      handleDescriptionSave();
    } else if (e.key === 'Escape') {
      setCustomDescription(tool.description || '');
      setIsEditingDescription(false);
    }
  };

  const handleCopyToolName = async (e: React.MouseEvent) => {
    e.stopPropagation();

    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(tool.name);
        setCopiedToolName(true);
        showToast(t('common.copySuccess'), 'success');
        setTimeout(() => setCopiedToolName(false), 2000);
      } else {
        // Fallback for HTTP or unsupported clipboard API
        const textArea = document.createElement('textarea');
        textArea.value = tool.name;
        textArea.style.position = 'fixed';
        textArea.style.left = '-9999px';
        document.body.appendChild(textArea);
        textArea.focus();
        textArea.select();
        try {
          document.execCommand('copy');
          setCopiedToolName(true);
          showToast(t('common.copySuccess'), 'success');
          setTimeout(() => setCopiedToolName(false), 2000);
        } catch (err) {
          showToast(t('common.copyFailed'), 'error');
          console.error('Copy to clipboard failed:', err);
        }
        document.body.removeChild(textArea);
      }
    } catch (error) {
      showToast(t('common.copyFailed'), 'error');
      console.error('Copy to clipboard failed:', error);
    }
  };

  const handleRunTool = async (arguments_: Record<string, any>) => {
    setIsRunning(true);
    try {
      // filter empty values, but send a required object even when it is empty
      arguments_ = Object.fromEntries(
        Object.entries(arguments_).filter(
          ([key, v]) =>
            !isEmptyValue(v) || (requiredParams.includes(key) && JSON.stringify(v) === '{}'),
        ),
      );
      const result = await callTool(
        {
          toolName: tool.name,
          arguments: arguments_,
        },
        server,
        routeKey,
      );

      setResultRoute(routeKey);
      setResult(result);
      // Clear form data on successful submission
      // clearStoredFormData()
    } catch (error) {
      setResult({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error occurred',
      });
    } finally {
      setIsRunning(false);
    }
  };

  const handleCancelRun = () => {
    setShowRunForm(false);
    // Clear form data when cancelled
    clearStoredFormData();
    setResult(null);
  };

  const handleCloseResult = () => {
    setResult(null);
  };

  return (
    <div
      className="hub-card overflow-hidden"
      style={{ marginBottom: 8 }}
    >
      <div
        className="flex justify-between items-center gap-2 px-3 py-2.5 cursor-pointer hover:bg-[var(--hub-surface-hover)] transition-colors"
        onClick={(e) => {
          e.stopPropagation();
          setIsExpanded(!isExpanded);
        }}
      >
        <div className="flex-1 min-w-0 flex items-center gap-1.5 flex-wrap">
          <span className="hub-mono font-medium" style={{ fontSize: 13, color: 'var(--hub-ink)' }}>
            {toolDisplayName}
          </span>
          {isNew && <span className="hub-tag accent">{t('tool.new')}</span>}
          {tool.fileStaging?.enabled && (
            <span className="hub-tag accent">{t('tool.fileStagingBadge')}</span>
          )}
          {Boolean(tool._meta && (tool._meta.ui || tool._meta['ui/resourceUri'])) && (
            <span className="hub-tag accent" title={t('tool.mcpAppHint')}>
              {t('tool.mcpApp')}
            </span>
          )}
          {toolTags.map((tag) => (
            <span key={tag} className="hub-tag">
              {tag}
            </span>
          ))}
          <button
            className="hub-icon-btn sm"
            onClick={handleCopyToolName}
            title={t('common.copy')}
          >
            {copiedToolName
              ? <Check size={12} style={{ color: 'var(--hub-ok)' }} />
              : <Copy size={12} />}
          </button>
          <span className="flex items-center gap-1" style={{ fontSize: 12, color: 'var(--hub-ink-3)' }}>
            {isEditingDescription ? (
              <>
                <input
                  ref={descriptionInputRef}
                  type="text"
                  className="hub-input"
                  style={{ height: 26, fontSize: 12, width: textWidth > 0 ? `${textWidth + 20}px` : 160, minWidth: 80 }}
                  value={customDescription}
                  onChange={handleDescriptionChange}
                  onKeyDown={handleDescriptionKeyDown}
                  onClick={(e) => e.stopPropagation()}
                />
                <button
                  className="hub-icon-btn sm"
                  onClick={(e) => { e.stopPropagation(); handleDescriptionSave(); }}
                  disabled={isResettingDescription}
                >
                  <Check size={12} style={{ color: 'var(--hub-ok)' }} />
                </button>
                <ResetDescriptionButton
                  title={t('tool.restoreDefault')}
                  onClick={(e) => { e.stopPropagation(); handleDescriptionReset(); }}
                  disabled={isResettingDescription}
                  loading={isResettingDescription}
                />
              </>
            ) : (
              <>
                <span ref={descriptionTextRef} title={defaultDescriptionTooltip}>
                  {descriptionInfo.currentDescription}
                </span>
                {descriptionInfo.hasDescriptionOverride && (
                  <span
                    className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium"
                    style={{
                      color: 'var(--hub-accent)',
                      borderColor: 'var(--hub-line)',
                      background: 'var(--hub-bg-2)',
                    }}
                    title={defaultDescriptionTooltip}
                  >
                    {t('tool.descriptionModifiedBadge')}
                  </span>
                )}
                {!readOnly && (
                  <>
                    <button
                      className="hub-icon-btn sm"
                      onClick={(e) => { e.stopPropagation(); handleDescriptionEdit(); }}
                    >
                      <Edit size={12} />
                    </button>
                    <ResetDescriptionButton
                      title={t('tool.restoreDefault')}
                      onClick={(e) => { e.stopPropagation(); handleDescriptionReset(); }}
                      disabled={isResettingDescription}
                      loading={isResettingDescription}
                    />
                  </>
                )}
              </>
            )}
          </span>
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          {cost != null && (
            <span
              className="hub-mono flex-shrink-0"
              style={{ fontSize: 11, color: 'var(--hub-ink-3)' }}
              title={t('cost.estimate')}
            >
              Σ {formatTokens(cost)}
            </span>
          )}
          <div className="flex h-[26px] items-center" onClick={(e) => e.stopPropagation()}>
            <Switch
              checked={tool.enabled ?? true}
              onCheckedChange={handleToggle}
              disabled={isRunning || readOnly}
              size="card"
              aria-label={`${t((tool.enabled ?? true) ? 'server.disable' : 'server.enable')} ${toolDisplayName}`}
            />
          </div>
          <button
            onClick={(e) => {
              e.stopPropagation();
              setIsExpanded(true);
              setShowRunForm(true);
            }}
            className="hub-btn sm"
            style={{ color: 'var(--hub-accent)' }}
            disabled={isRunning || !tool.enabled}
          >
            {isRunning ? <Loader size={12} className="animate-spin" /> : <Play size={12} />}
            <span>{isRunning ? t('tool.running') : t('tool.run')}</span>
          </button>
          <button className="hub-icon-btn sm">
            {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        </div>
      </div>

      {isExpanded && (
        <div style={{ borderTop: '1px solid var(--hub-line-2)', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {descriptionInfo.hasDescriptionOverride && descriptionInfo.defaultDescription && (
            <div
              style={{
                background: 'var(--hub-bg-2)',
                borderRadius: 7,
                padding: '8px 12px',
                border: '1px dashed var(--hub-line)',
                fontSize: 11.5,
                color: 'var(--hub-ink-3)',
              }}
            >
              <span className="hub-sect" style={{ marginRight: 6 }}>
                {t('tool.defaultDescriptionLabel')}
              </span>
              <span className="whitespace-pre-wrap break-words">
                {descriptionInfo.defaultDescription}
              </span>
            </div>
          )}

          {!showRunForm && (!readOnly || normalizedServerTags.length > 0 || toolTags.length > 0) && (
            <div
              className="flex flex-wrap items-center gap-1.5"
              style={{
                background: 'var(--hub-bg-2)',
                borderRadius: 7,
                padding: '6px 10px',
                border: '1px solid var(--hub-line)',
              }}
            >
              <label
                className="hub-sect mr-1 cursor-help"
                htmlFor={!readOnly ? tagInputId : undefined}
                title={t('tool.tagsHelp')}
              >
                {t('tool.tags')}
              </label>
              {normalizedServerTags.map((tag) => (
                <span
                  key={`inherited-${tag}`}
                  className="hub-tag muted inline-flex items-center gap-1"
                  style={{ borderStyle: 'dashed' }}
                  title={t('tool.inheritedTagTooltip')}
                >
                  <span>{tag}</span>
                  <span style={{ fontSize: 10, opacity: 0.8 }}>{t('tool.inheritedFromServer')}</span>
                </span>
              ))}
              {toolTags.map((tag) => (
                <span
                  key={`own-${tag}`}
                  className={`hub-tag inline-flex items-center gap-1${serverTagKeys.has(tagKey(tag)) ? ' muted' : ''}`}
                  title={serverTagKeys.has(tagKey(tag)) ? t('tool.inheritedTagTooltip') : undefined}
                >
                  <span>{tag}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => void handleRemoveToolTag(tag)}
                      disabled={isSavingTags}
                      aria-label={t('tool.removeTag', { tag })}
                      className="inline-flex items-center hover:opacity-75 disabled:opacity-40"
                    >
                      <X size={11} />
                    </button>
                  )}
                </span>
              ))}
              {!readOnly && (
                <div className="flex items-center gap-1.5 flex-1 min-w-[180px] max-w-[280px]">
                  <input
                    id={tagInputId}
                    type="text"
                    className="hub-input flex-1 min-w-0"
                    style={{ height: 24, fontSize: 12 }}
                    value={tagDraft}
                    disabled={isSavingTags}
                    placeholder={t('tool.tagsPlaceholder')}
                    title={t('tool.tagsHelp')}
                    onChange={handleTagInputChange}
                    onKeyDown={handleTagInputKeyDown}
                  />
                  {tagDraft.trim() && (
                    <button
                      type="button"
                      className="hub-btn sm"
                      style={{ height: 24, padding: '0 8px' }}
                      disabled={isSavingTags}
                      onClick={() => void handleAddToolTag(tagDraft)}
                    >
                      {t('tool.addTag')}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {!showRunForm && (
            <details>
              <summary className="cursor-pointer rounded-md px-2.5 py-1 text-xs text-[var(--hub-ink-2)] hover:bg-[var(--hub-surface-hover)]">
                {t('tool.advancedSettings')}
              </summary>
              <div className="mt-2 flex flex-col gap-2.5">
                {/* Parameters a model sees; required ones cannot be hidden */}
                {schemaProperties.length > 0 && (
                  <div style={{ background: 'var(--hub-bg-2)', borderRadius: 7, padding: '8px 12px', border: '1px solid var(--hub-line)' }}>
                    <div className="hub-sect" style={{ marginBottom: 4 }}>{t('tool.visibleParams')}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--hub-ink-3)', marginBottom: 6 }}>
                      {t('tool.visibleParamsHelp')}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px' }}>
                      {schemaProperties.map((param) => {
                        const required = requiredParams.includes(param);
                        return (
                          <label
                            key={param}
                            className="hub-mono"
                            style={{ fontSize: 11.5, display: 'flex', alignItems: 'center', gap: 5 }}
                            title={required ? t('tool.requiredParam') : undefined}
                          >
                            <input
                              type="checkbox"
                              checked={required || !hiddenParams.includes(param)}
                              disabled={readOnly || required || isSavingHiddenParams}
                              onChange={(e) => handleParamVisibilityChange(param, e.target.checked)}
                            />
                            {param}
                            {required && ' *'}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div
                  className="flex items-center justify-between gap-3"
                  style={{
                    background: 'var(--hub-bg-2)',
                    borderRadius: 7,
                    padding: '8px 12px',
                    border: '1px solid var(--hub-line)',
                  }}
                >
                  <div>
                    <label className="hub-sect" htmlFor={compressionId}>
                      {t('tool.skipResultCompression')}
                    </label>
                    <div
                      id={`${compressionId}-help`}
                      className="mt-1"
                      style={{ fontSize: 11.5, color: 'var(--hub-ink-3)' }}
                    >
                      {t('tool.skipResultCompressionHelp')}
                    </div>
                  </div>
                  <Switch
                    id={compressionId}
                    aria-describedby={`${compressionId}-help`}
                    checked={skipCompression}
                    onCheckedChange={handleCompressionChange}
                    disabled={readOnly || isSavingCompression}
                    size="compact"
                    className="shrink-0"
                  />
                </div>

                {/* File staging configuration (stdio servers) */}
                {(isStdioServer || Boolean(tool.fileStaging)) && (
                  <ToolFileStagingEditor
                    serverName={server}
                    toolName={upstreamToolName(server, tool.name, nameSeparator)}
                    tool={tool}
                    hiddenParams={hiddenParams}
                    readOnly={readOnly}
                    serverHasStagingAdapter={serverHasStagingAdapter}
                    serverStagingAdapter={serverStagingAdapter}
                    onConfigureServerStaging={onConfigureServerStaging}
                    onSaved={onFileStagingUpdate}
                  />
                )}
              </div>
            </details>
          )}

          {/* Schema Display */}
          {!showRunForm && (
            <div style={{ background: 'var(--hub-bg-2)', borderRadius: 7, padding: '8px 12px', border: '1px solid var(--hub-line)' }}>
              <div className="hub-sect" style={{ marginBottom: 6 }}>{t('tool.inputSchema')}</div>
              <pre className="hub-mono overflow-auto" style={{ fontSize: 11.5, color: 'var(--hub-ink-2)', margin: 0 }}>
                {JSON.stringify(tool.inputSchema, null, 2)}
              </pre>
            </div>
          )}

          {/* Run Form */}
          {showRunForm && (
            <div style={{ border: '1px solid var(--hub-line)', borderRadius: 8, padding: 14 }}>
              {routeStatus && (
                <div style={{ marginBottom: 12 }}>
                  <label htmlFor={routeSelectId} className="hub-sect block" style={{ marginBottom: 4 }}>
                    {t('tool.routeMember')}
                  </label>
                  <Select
                    id={routeSelectId}
                    size="sm"
                    value={routeKey}
                    onChange={setSelectedRoute}
                    disabled={isRunning}
                    placeholder={t('tool.noRouteMember')}
                    options={routeStatus.members.map((member) => ({
                      value: member.synonym,
                      label: [
                        member.synonym,
                        member.serverName,
                        member.isPrimary ? t('server.route.primaryBadge') : undefined,
                        member.status !== 'ok' ? member.reason || member.status : undefined,
                      ]
                        .filter(Boolean)
                        .join(' · '),
                      disabled: member.status !== 'ok',
                    }))}
                  />
                </div>
              )}
              <DynamicForm
                schema={tool.inputSchema || { type: 'object' }}
                onSubmit={handleRunTool}
                onCancel={handleCancelRun}
                loading={isRunning}
                storageKey={getStorageKey()}
                title={t('tool.runToolWithName', {
                  name: toolDisplayName,
                })}
              />
              {result && (
                <div style={{ marginTop: 12 }}>
                  {resultRoute && (
                    <div style={{ fontSize: 11.5, color: 'var(--hub-ink-3)', marginBottom: 4 }}>
                      {t('tool.routeMember')}: <span className="hub-mono">{resultRoute}</span>
                    </div>
                  )}
                  <ToolResult result={result} onClose={handleCloseResult} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default ToolCard;
