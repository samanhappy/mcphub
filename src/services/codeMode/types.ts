/**
 * Configuration, limits, error taxonomy, and runner abstraction for Smart Routing Code Mode.
 */

export interface SmartRoutingCodeModeConfig {
  /** Master opt-in switch (off by default). */
  enabled?: boolean;
  /** Expose `execute_code_read` alongside `execute_code` (default: true when codeMode is enabled). */
  readOnlyVariantEnabled?: boolean;
  /** Wall-clock timeout for a full script execution including upstream tool waits (ms). */
  timeoutMs?: number;
  /** Synchronous JavaScript CPU execution budget inside the sandbox (ms). */
  cpuTimeoutMs?: number;
  /** QuickJS heap memory cap (MB). */
  memoryLimitMb?: number;
  /** Maximum number of `tools.call` invocations per run. */
  maxToolCalls?: number;
  /** Maximum number of `tools.search` invocations per run, counted separately from `maxToolCalls`. */
  maxSearchCalls?: number;
  /** Maximum script source size (bytes). */
  maxSourceBytes?: number;
  /** Maximum captured console log size (bytes). */
  maxLogBytes?: number;
  /**
   * Maximum raw byte size of a single intermediate upstream tool result allowed to enter the
   * sandbox. Bounds what scripts can read, not what they return; see `maxOutputBytes`.
   */
  maxToolResultBytes?: number;
  /** Maximum serialized final return value size (bytes). */
  maxOutputBytes?: number;
  /** Maximum number of concurrent sandbox executions per MCPHub instance. */
  maxConcurrentRuns?: number;
}

export type ResolvedCodeModeConfig = Required<SmartRoutingCodeModeConfig>;

export const DEFAULT_CODE_MODE_CONFIG: ResolvedCodeModeConfig = {
  enabled: false,
  readOnlyVariantEnabled: true,
  timeoutMs: 55_000,
  cpuTimeoutMs: 5_000,
  memoryLimitMb: 32,
  maxToolCalls: 50,
  maxSearchCalls: 10,
  maxSourceBytes: 32_768,
  maxLogBytes: 16_384,
  maxToolResultBytes: 524_288,
  maxOutputBytes: 65_536,
  maxConcurrentRuns: 8,
};

export const CODE_MODE_LIMIT_BOUNDS = {
  timeoutMs: { min: 500, max: 300_000 },
  cpuTimeoutMs: { min: 100, max: 30_000 },
  memoryLimitMb: { min: 4, max: 256 },
  maxToolCalls: { min: 1, max: 100 },
  maxSearchCalls: { min: 1, max: 100 },
  maxSourceBytes: { min: 256, max: 262_144 },
  maxLogBytes: { min: 256, max: 131_072 },
  maxToolResultBytes: { min: 4_096, max: 4_194_304 },
  maxOutputBytes: { min: 1_024, max: 1_048_576 },
  maxConcurrentRuns: { min: 1, max: 32 },
} as const;

export type CodeModeNumericField = keyof typeof CODE_MODE_LIMIT_BOUNDS;

export const parseCodeModeInteger = (
  value: unknown,
  field: CodeModeNumericField,
): number | undefined => {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  if (!Number.isInteger(parsed)) {
    return undefined;
  }
  const { min, max } = CODE_MODE_LIMIT_BOUNDS[field];
  if (parsed < min || parsed > max) {
    return undefined;
  }
  return parsed;
};

export const normalizeCodeModeConfig = (
  config?: SmartRoutingCodeModeConfig,
): ResolvedCodeModeConfig => ({
  enabled: config?.enabled === true,
  readOnlyVariantEnabled: config?.readOnlyVariantEnabled ?? DEFAULT_CODE_MODE_CONFIG.readOnlyVariantEnabled,
  timeoutMs: parseCodeModeInteger(config?.timeoutMs, 'timeoutMs') ?? DEFAULT_CODE_MODE_CONFIG.timeoutMs,
  cpuTimeoutMs:
    parseCodeModeInteger(config?.cpuTimeoutMs, 'cpuTimeoutMs') ?? DEFAULT_CODE_MODE_CONFIG.cpuTimeoutMs,
  memoryLimitMb:
    parseCodeModeInteger(config?.memoryLimitMb, 'memoryLimitMb') ??
    DEFAULT_CODE_MODE_CONFIG.memoryLimitMb,
  maxToolCalls:
    parseCodeModeInteger(config?.maxToolCalls, 'maxToolCalls') ?? DEFAULT_CODE_MODE_CONFIG.maxToolCalls,
  maxSearchCalls:
    parseCodeModeInteger(config?.maxSearchCalls, 'maxSearchCalls') ??
    DEFAULT_CODE_MODE_CONFIG.maxSearchCalls,
  maxSourceBytes:
    parseCodeModeInteger(config?.maxSourceBytes, 'maxSourceBytes') ??
    DEFAULT_CODE_MODE_CONFIG.maxSourceBytes,
  maxLogBytes:
    parseCodeModeInteger(config?.maxLogBytes, 'maxLogBytes') ?? DEFAULT_CODE_MODE_CONFIG.maxLogBytes,
  maxToolResultBytes:
    parseCodeModeInteger(config?.maxToolResultBytes, 'maxToolResultBytes') ??
    DEFAULT_CODE_MODE_CONFIG.maxToolResultBytes,
  maxOutputBytes:
    parseCodeModeInteger(config?.maxOutputBytes, 'maxOutputBytes') ??
    DEFAULT_CODE_MODE_CONFIG.maxOutputBytes,
  maxConcurrentRuns:
    parseCodeModeInteger(config?.maxConcurrentRuns, 'maxConcurrentRuns') ??
    DEFAULT_CODE_MODE_CONFIG.maxConcurrentRuns,
});

export type CodeSandboxErrorKind =
  | 'syntax_error'
  | 'runtime_error'
  | 'timeout'
  | 'cpu_timeout'
  | 'memory_limit'
  | 'call_budget_exceeded'
  | 'source_too_large'
  | 'output_too_large'
  | 'tool_result_too_large'
  | 'tool_timeout'
  | 'tool_error'
  | 'unknown_tool'
  | 'concurrency_limit'
  | 'unauthorized'
  | 'readonly_violation'
  | 'elicitation_unsupported'
  | 'disabled';

export interface CodeSandboxErrorOptions {
  /**
   * Latest value the script saved with `tools.checkpoint(value)` before the run failed.
   * Always JSON-serializable; `undefined` means the script never checkpointed.
   */
  partial?: unknown;
}

export class CodeSandboxError extends Error {
  public readonly kind: CodeSandboxErrorKind;
  /** See {@link CodeSandboxErrorOptions.partial}. */
  public readonly partial?: unknown;

  constructor(kind: CodeSandboxErrorKind, message: string, options?: CodeSandboxErrorOptions) {
    super(message);
    this.name = 'CodeSandboxError';
    this.kind = kind;
    if (options?.partial !== undefined) {
      this.partial = options.partial;
    }
  }
}

export interface CodeModeToolCallSummary {
  name: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export interface CodeSandboxToolCallOptions {
  /** Per-call deadline in milliseconds. Defaults to the run's remaining wall-clock budget. */
  timeoutMs?: number;
  /**
   * When `false`, a failed call resolves to `{ ok: false, error }` instead of rejecting, and a
   * successful one resolves to `{ ok: true, value }`. Defaults to `true` (reject on failure).
   */
  throwOnError?: boolean;
}

/** What `tools.call(name, args, { throwOnError: false })` resolves to. */
export type CodeSandboxToolCallOutcome =
  | { ok: true; value: unknown }
  | { ok: false; error: { kind: CodeSandboxErrorKind; message: string } };

export interface CodeSearchOptions {
  limit?: number;
  tags?: string[];
  servers?: string[];
}

export interface CodeModeBudgetCounter {
  used: number;
  limit: number;
  remaining: number;
}

/** Snapshot returned by `tools.budget()`; reading it never consumes either budget. */
export interface CodeModeBudgetSnapshot {
  calls: CodeModeBudgetCounter;
  searches: CodeModeBudgetCounter;
  elapsedMs: number;
  remainingMs: number;
}

/**
 * What `tools.describe(toolName)` resolves to: the tool as the route's `describe_tool` shows it
 * (hidden parameters already removed), plus a TypeScript call signature for `tools.call`.
 */
export interface CodeSandboxToolDescription {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  signature: string;
}

export interface CodeSandboxBridge {
  search(query: string, options?: CodeSearchOptions): Promise<unknown>;
  describe(toolName: string): Promise<CodeSandboxToolDescription>;
  call(
    toolName: string,
    args?: Record<string, unknown>,
    options?: CodeSandboxToolCallOptions,
  ): Promise<unknown>;
  budget(): CodeModeBudgetSnapshot | Promise<CodeModeBudgetSnapshot>;
}

export interface CodeSandboxRunRequest {
  code: string;
  limits: Pick<
    ResolvedCodeModeConfig,
    | 'timeoutMs'
    | 'cpuTimeoutMs'
    | 'memoryLimitMb'
    | 'maxSourceBytes'
    | 'maxLogBytes'
    | 'maxOutputBytes'
    | 'maxConcurrentRuns'
  >;
  bridge: CodeSandboxBridge;
}

export interface CodeSandboxRunResult {
  value: unknown;
  logs: string[];
  truncatedLogs: boolean;
}

export interface CodeSandboxRunner {
  /**
   * Resolve with the script's return value, or reject with a {@link CodeSandboxError}. A
   * rejection carries the script's latest `tools.checkpoint(value)` as `partial`, if any.
   */
  run(request: CodeSandboxRunRequest): Promise<CodeSandboxRunResult>;
}

/** Error payload returned (as JSON text with `isError: true`) when a code-mode run fails. */
export interface CodeModeExecutionErrorResponse {
  error: { kind: CodeSandboxErrorKind; message: string };
  toolCalls: CodeModeToolCallSummary[];
  /** Latest `tools.checkpoint(value)`; omitted when the script never checkpointed. */
  partial?: unknown;
}

export interface CodeModeExecutionResponse {
  value: unknown;
  logs: string[];
  truncatedLogs?: boolean;
  toolCalls: CodeModeToolCallSummary[];
}
