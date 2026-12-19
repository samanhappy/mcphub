/**
 * Code Mode orchestration service for Smart Routing ($smart and $smart/<group>).
 *
 * Bridges sandboxed JS (`execute_code` / `execute_code_read`) to MCPHub's existing
 * `search_tools` and `call_tool` dispatch paths without introducing a new permission surface.
 */

import type { Tool } from '../../types/index.js';
import { getSmartRoutingConfig } from '../../utils/smartRouting.js';
import { maybeCompressToolResult } from '../toolResultCompressionService.js';
import { isReservedStagingName } from '../fileStaging/tools.js';
import { getDefaultCodeSandboxRunner } from './quickjsWorkerRunner.js';
import { generateToolTypeScriptSignature } from './tsSignature.js';
import {
  CodeSandboxError,
  normalizeCodeModeConfig,
  type CodeModeBudgetSnapshot,
  type CodeModeExecutionErrorResponse,
  type CodeModeExecutionResponse,
  type CodeModeToolCallSummary,
  type CodeSandboxRunner,
  type CodeSandboxToolCallOptions,
  type CodeSandboxToolCallOutcome,
  type CodeSandboxToolDescription,
  type CodeSearchOptions,
  type ResolvedCodeModeConfig,
} from './types.js';

const parseCodeSearchOptions = (
  options: unknown,
): { limit: number; tags?: string[]; servers?: string[] } => {
  if (options === undefined) {
    return { limit: 10 };
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('tools.search options must be an object');
  }
  const record = options as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(
    (key) => key !== 'limit' && key !== 'tags' && key !== 'servers',
  );
  if (unknownKeys.length > 0) {
    throw new Error(`Unknown tools.search option(s): ${unknownKeys.join(', ')}`);
  }
  const { limit: rawLimit, tags, servers } = record;
  if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit))) {
    throw new Error('tools.search limit option must be a finite number');
  }
  if (
    tags !== undefined &&
    (!Array.isArray(tags) || !tags.every((tag): tag is string => typeof tag === 'string'))
  ) {
    throw new Error('tools.search options.tags must be an array of strings');
  }
  if (
    servers !== undefined &&
    (!Array.isArray(servers) ||
      !servers.every((server): server is string => typeof server === 'string'))
  ) {
    throw new Error('tools.search options.servers must be an array of strings');
  }
  return {
    limit: typeof rawLimit === 'number' ? rawLimit : 10,
    ...(tags !== undefined ? { tags } : {}),
    ...(servers !== undefined ? { servers } : {}),
  };
};

export const CODE_MODE_TOOL_NAMES = new Set(['execute_code', 'execute_code_read']);

const RESERVED_META_TOOL_NAMES = new Set([
  'search_tools',
  'describe_tool',
  'call_tool',
  'execute_code',
  'execute_code_read',
]);

/**
 * MCP-spec-aligned read-only check:
 * Requires an explicit `readOnlyHint: true` and must not explicitly mark `destructiveHint: true`.
 * Note: MCP tool annotations are self-declared advisory hints from upstream servers.
 */
export const isToolReadOnly = (tool: Pick<Tool, 'annotations'> | undefined): boolean => {
  const annotations = tool?.annotations;
  if (!annotations || typeof annotations !== 'object') {
    return false;
  }
  return annotations.readOnlyHint === true && annotations.destructiveHint !== true;
};

/**
 * Unwrap an MCP `CallToolResult` for ergonomic consumption inside a code-mode script:
 * - `isError: true` throws a `tool_error` CodeSandboxError with the error text.
 * - `structuredContent` is returned directly when present.
 * - A single text content block is JSON-parsed when valid JSON, else returned as a string.
 * - Mixed or binary content is returned as the raw `CallToolResult`.
 */
export const unwrapToolCallResult = (result: any): unknown => {
  if (!result || typeof result !== 'object') {
    return result;
  }

  if (result.isError === true) {
    const errorText = Array.isArray(result.content)
      ? result.content
          .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
          .map((block: any) => block.text)
          .join('\n')
      : '';
    throw new CodeSandboxError('tool_error', errorText || 'Upstream tool returned an error');
  }

  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }

  if (
    Array.isArray(result.content) &&
    result.content.length === 1 &&
    result.content[0]?.type === 'text' &&
    typeof result.content[0].text === 'string'
  ) {
    const text = result.content[0].text;
    const trimmed = text.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return text;
      }
    }
    return text;
  }

  return result;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const resultText = (result: any): string =>
  Array.isArray(result?.content)
    ? result.content
        .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
        .map((block: any) => block.text)
        .join('\n')
    : '';

/**
 * Turn a `describe_tool` result into what `tools.describe()` returns. Every failure the route
 * reports (a tool that does not exist, is outside the route's scope, or is denied by a tool
 * policy) becomes `unknown_tool`: `describe_tool` deliberately answers all three the same way,
 * so the sandbox must not reveal which one applied either.
 */
export const toCodeSandboxToolDescription = (
  result: any,
  toolName: string,
): CodeSandboxToolDescription => {
  if (!isPlainObject(result) || result.isError === true) {
    // Always the same text: forwarding the route's own message would still let a script tell
    // a policy denial (plain-text "Tool not available") from a missing or out-of-scope tool.
    throw new CodeSandboxError('unknown_tool', `Tool '${toolName}' not found or not available`);
  }

  let tool: unknown;
  try {
    tool = JSON.parse(resultText(result))?.tool;
  } catch {
    tool = undefined;
  }
  if (!isPlainObject(tool) || typeof tool.name !== 'string') {
    throw new Error(`describe_tool returned no usable description for '${toolName}'`);
  }

  const inputSchema = isPlainObject(tool.inputSchema) ? tool.inputSchema : { type: 'object' };
  return {
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    inputSchema,
    ...(isPlainObject(tool.outputSchema) ? { outputSchema: tool.outputSchema } : {}),
    ...(isPlainObject(tool.annotations) ? { annotations: tool.annotations } : {}),
    signature: generateToolTypeScriptSignature(tool.name, inputSchema),
  };
};

const assertResultWithinBytes = (value: unknown, maxBytes: number, toolName: string): void => {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return;
  }
  if (serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw new CodeSandboxError(
      'tool_result_too_large',
      `Result from tool '${toolName}' exceeded the ${maxBytes}-byte intermediate limit`,
    );
  }
};

/**
 * Milliseconds withheld from the wall-clock budget so a per-call deadline always fires
 * before the worker is terminated, which keeps the failure catchable inside the script.
 */
const TOOL_CALL_DEADLINE_RESERVE_MS = 100;

/**
 * Validate `tools.call(name, args, { timeoutMs })`. Throws a plain `Error` (surfaced to the
 * guest as a catchable rejection) instead of silently ignoring a malformed deadline.
 */
export const parseToolCallTimeoutMs = (
  options?: CodeSandboxToolCallOptions,
): number | undefined => {
  const raw = options?.timeoutMs;
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new Error('tools.call option timeoutMs must be a positive number of milliseconds');
  }
  return Math.floor(raw);
};

const TOOL_CALL_OPTION_KEYS = new Set(['timeoutMs', 'throwOnError']);

/**
 * Validate the third argument of `tools.call(name, args, options)`. Like `tools.search`, a
 * non-object value or an unknown key rejects with a plain `Error` rather than being ignored, so
 * a typo such as `{ throwOnEror: false }` cannot silently fall back to throwing mode.
 */
export const parseToolCallOptions = (
  options: unknown,
): { timeoutMs?: number; throwOnError: boolean } => {
  if (options === undefined) {
    return { throwOnError: true };
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('tools.call options must be an object');
  }
  const record = options as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !TOOL_CALL_OPTION_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new Error(`Unknown tools.call option(s): ${unknownKeys.join(', ')}`);
  }
  const { throwOnError } = record;
  if (throwOnError !== undefined && typeof throwOnError !== 'boolean') {
    throw new Error('tools.call option throwOnError must be a boolean');
  }
  const timeoutMs = parseToolCallTimeoutMs(record as CodeSandboxToolCallOptions);
  return {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    throwOnError: throwOnError !== false,
  };
};

/**
 * Reject with a catchable `tool_timeout` rather than letting a single unresponsive upstream
 * consume the whole run. The abandoned upstream request keeps running; its result is discarded.
 *
 * `work` receives a signal that aborts when the deadline fires. `Promise.race` cannot stop the
 * losing branch, so any step that would start new work after the deadline (such as dispatching
 * once a slow metadata lookup finally returns) must check the signal first.
 */
const withDeadline = <T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  toolName: string,
): Promise<T> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new CodeSandboxError(
        'tool_timeout',
        `Tool '${toolName}' did not respond within ${timeoutMs}ms`,
      );
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });

  return Promise.race([work(controller.signal), deadline]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
};

/** Model-facing description of the failure payload, shared by both code-mode tools. */
const ERROR_PAYLOAD_NOTE =
  'On failure the result is { error: { kind, message }, toolCalls, partial? }: toolCalls lists each finished call, even after a timeout, and partial is the latest tools.checkpoint value (omitted if none). A successful run returns its value and never includes partial.';

export const buildCodeModeMetaTools = (
  config: ResolvedCodeModeConfig,
  scopeDescription: string,
  serversList: string,
  availableTags?: readonly string[],
): any[] => {
  if (!config.enabled) {
    return [];
  }

  const tagsLine = availableTags?.length ? `\nAvailable tags: ${availableTags.join(', ')}` : '';
  const codeSchema = {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description:
          'Async JavaScript function body. Use `await tools.search(query, { limit?, tags?, servers? })`, `await tools.describe(toolName)`, `await tools.call(toolName, args, { timeoutMs?, throwOnError? })`, `await tools.budget()`, `tools.checkpoint(value)`, `console.log(...)`, and `return value;`.',
      },
    },
    required: ['code'],
  };

  const tools: any[] = [
    {
      name: 'execute_code',
      description: `Run an async JavaScript function body in an isolated sandbox to orchestrate multiple tool calls across ${scopeDescription} in a single turn.

Available sandbox API:
- await tools.search(query, { limit?, tags?, servers? }) — semantic search for tools in your scope
- await tools.describe(toolName) — { name, description, inputSchema, outputSchema?, annotations?, signature } for one tool in your scope. When a search result has no inputSchema, describe it before calling it. Throws an Error named "unknown_tool" for a tool outside your scope. Does not count toward the tool-call limit.
- await tools.call(toolName, args?, { timeoutMs?, throwOnError? }) — invoke any authorized tool in your scope (returns unwrapped JSON/structuredContent; a failure rejects with an Error whose \`name\` is its kind, e.g. "tool_error" for an upstream isError). Each call has its own deadline (default: whatever is left of the run budget); an expired call fails with "tool_timeout". Pass \`throwOnError: false\` to get \`{ ok: true, value }\` or \`{ ok: false, error: { kind, message } }\` instead of a rejection, so one failing call does not end a loop.
- await tools.budget() — returns { calls: { used, limit, remaining }, searches: { used, limit, remaining }, elapsedMs, remainingMs } without consuming either budget; check it before loops so the script can adapt instead of failing mid-way
- tools.checkpoint(value) — synchronously save a JSON-serializable partial result; only the latest is kept. If the run then fails (including a timeout), it is returned as \`partial\`. Throws a catchable "output_too_large" error if the value exceeds the output limit, keeping the previous checkpoint.
- console.log / info / warn / error — captured and returned alongside your return value

${ERROR_PAYLOAD_NOTE}

Limits: ${config.timeoutMs}ms timeout, ${config.cpuTimeoutMs}ms JS CPU, ${config.memoryLimitMb}MB memory, max ${config.maxToolCalls} tools.call and ${config.maxSearchCalls} tools.search per run (counted separately). No network, filesystem, or process access.

Available servers: ${serversList}${tagsLine}`,
      inputSchema: codeSchema,
      annotations: {
        title: 'Execute Code',
        openWorldHint: true,
      },
    },
  ];

  if (config.readOnlyVariantEnabled) {
    tools.push({
      name: 'execute_code_read',
      description: `Read-only variant of execute_code for ${scopeDescription}. Runs an async JavaScript function body in the same isolated sandbox with the same tools.search() and tools.describe(), but tools.call() is restricted to tools whose descriptors declare readOnlyHint: true (and not destructiveHint: true). Calls whose tool metadata cannot be resolved are refused. Same sandbox API as execute_code, including tools.call(toolName, args?, { timeoutMs?, throwOnError? }); with throwOnError: false a refused call resolves to { ok: false, error: { kind: "readonly_violation", message } } instead of rejecting.

Same sandbox API as execute_code, including tools.checkpoint(value). ${ERROR_PAYLOAD_NOTE}

Note: read-only annotations are advisory hints declared by upstream servers.

Available servers: ${serversList}${tagsLine}`,
      inputSchema: codeSchema,
      annotations: {
        title: 'Execute Code (Read-Only)',
        readOnlyHint: true,
        destructiveHint: false,
      },
    });
  }

  return tools;
};

export interface ExecuteCodeDependencies {
  searchTools: (
    query: string,
    limit: number,
    options?: Pick<CodeSearchOptions, 'tags' | 'servers'>,
  ) => Promise<any>;
  callTool: (toolName: string, args: Record<string, unknown>) => Promise<any>;
  /**
   * Run the route's own `describe_tool` for `toolName`, so `tools.describe()` gets the same
   * scoping, tool policies, and hidden-parameter removal as a client calling it directly.
   * Optional only so callers without a describe path fail clearly instead of failing open.
   */
  describeTool?: (toolName: string) => Promise<any>;
  resolveToolMetadata: (toolName: string) => Promise<Tool | undefined>;
  group?: string;
  runner?: CodeSandboxRunner;
}

export const handleExecuteCodeRequest = async (
  params: { code?: unknown; readOnly: boolean },
  deps: ExecuteCodeDependencies,
): Promise<any> => {
  const smartRoutingConfig = await getSmartRoutingConfig();
  const codeMode = normalizeCodeModeConfig(smartRoutingConfig.codeMode);

  if (!codeMode.enabled) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: {
              kind: 'disabled',
              message: 'Smart Routing Code Mode is not enabled on this server.',
            },
          }),
        },
      ],
    };
  }

  if (params.readOnly && !codeMode.readOnlyVariantEnabled) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: {
              kind: 'disabled',
              message: 'execute_code_read is disabled on this server.',
            },
          }),
        },
      ],
    };
  }

  if (typeof params.code !== 'string' || params.code.trim().length === 0) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: {
              kind: 'syntax_error',
              message: 'code parameter is required and must be a non-empty string.',
            },
          }),
        },
      ],
    };
  }

  const toolCalls: CodeModeToolCallSummary[] = [];
  // Discovery and execution draw on separate budgets so searching for the right tool never
  // eats into the calls a script needs to do its actual work.
  let usedCalls = 0;
  let usedSearches = 0;

  const consumeCallBudget = () => {
    if (usedCalls >= codeMode.maxToolCalls) {
      throw new CodeSandboxError(
        'call_budget_exceeded',
        `Exceeded maximum tool calls per run (${codeMode.maxToolCalls}): ${usedCalls} calls completed`,
      );
    }
    usedCalls += 1;
  };

  const consumeSearchBudget = () => {
    if (usedSearches >= codeMode.maxSearchCalls) {
      throw new CodeSandboxError(
        'call_budget_exceeded',
        `Exceeded maximum tool searches per run (${codeMode.maxSearchCalls}): ${usedSearches} searches completed`,
      );
    }
    usedSearches += 1;
  };

  const runner = deps.runner ?? getDefaultCodeSandboxRunner();
  const runStartedAt = Date.now();

  const readBudget = (): CodeModeBudgetSnapshot => {
    const elapsedMs = Date.now() - runStartedAt;
    return {
      calls: {
        used: usedCalls,
        limit: codeMode.maxToolCalls,
        remaining: Math.max(0, codeMode.maxToolCalls - usedCalls),
      },
      searches: {
        used: usedSearches,
        limit: codeMode.maxSearchCalls,
        remaining: Math.max(0, codeMode.maxSearchCalls - usedSearches),
      },
      elapsedMs,
      remainingMs: Math.max(0, codeMode.timeoutMs - elapsedMs),
    };
  };

  /**
   * One `tools.call` dispatch: budget, built-in refusal, per-call deadline, read-only check,
   * upstream call, unwrap, and trace entry. Failures carry a `CodeSandboxError` kind (anything
   * else reports `runtime_error`); the bridge either rejects with them (the default) or, with
   * `throwOnError: false`, settles them as `{ ok: false, error }`.
   */
  const invokeTool = async (
    toolName: string,
    args: Record<string, unknown> | undefined,
    requestedTimeoutMs: number | undefined,
  ): Promise<unknown> => {
    consumeCallBudget();
    if (isReservedStagingName(toolName) || RESERVED_META_TOOL_NAMES.has(toolName)) {
      throw new CodeSandboxError(
        'unauthorized',
        `Hub built-in tool '${toolName}' cannot be called from code mode`,
      );
    }

    const startedAt = Date.now();
    try {
      // Per-call deadline: explicit `timeoutMs` wins, but never beyond what is left of
      // the run's wall-clock budget. Without one, the call is capped at the remaining
      // budget so a hang rejects catchably instead of terminating the worker.
      const remainingBudgetMs = Math.max(0, codeMode.timeoutMs - (Date.now() - runStartedAt));
      const callDeadlineMs = Math.max(0, remainingBudgetMs - TOOL_CALL_DEADLINE_RESERVE_MS);
      const effectiveTimeoutMs =
        requestedTimeoutMs === undefined
          ? callDeadlineMs
          : Math.min(requestedTimeoutMs, callDeadlineMs);

      if (effectiveTimeoutMs < 1) {
        throw new CodeSandboxError(
          'tool_timeout',
          `Tool '${toolName}' was not called: the ${codeMode.timeoutMs}ms run budget is exhausted`,
        );
      }

      // The deadline covers read-only metadata verification as well as the upstream call:
      // a slow lookup must not consume budget outside the per-call timeout, or the worker's
      // wall clock can fire first and discard results the script could still have produced.
      const raw = await withDeadline(
        async (signal) => {
          if (params.readOnly) {
            const tool = await deps.resolveToolMetadata(toolName);
            // Fail closed: a read-only run may only call tools it can positively verify.
            if (!tool) {
              throw new CodeSandboxError(
                'readonly_violation',
                `Tool '${toolName}' metadata is unavailable, so execute_code_read cannot verify it is read-only`,
              );
            }
            if (!isToolReadOnly(tool)) {
              throw new CodeSandboxError(
                'readonly_violation',
                `Tool '${toolName}' is not permitted in execute_code_read (requires readOnlyHint: true and destructiveHint !== true)`,
              );
            }
          }
          // The script may already have received tool_timeout while the lookup was in
          // flight. Never dispatch an upstream call after its deadline has passed.
          if (signal.aborted) {
            throw signal.reason;
          }
          try {
            return await deps.callTool(toolName, args ?? {});
          } catch (dispatchError) {
            // An exception thrown by the upstream dispatch is the tool failing, the same
            // as an `isError` result, so both report `tool_error`. A sandbox error that
            // propagates out of the dispatch keeps its own kind.
            if (dispatchError instanceof CodeSandboxError) {
              throw dispatchError;
            }
            throw new CodeSandboxError(
              'tool_error',
              dispatchError instanceof Error ? dispatchError.message : String(dispatchError),
            );
          }
        },
        effectiveTimeoutMs,
        toolName,
      );
      const unwrapped = unwrapToolCallResult(raw);
      assertResultWithinBytes(unwrapped, codeMode.maxToolResultBytes, toolName);
      toolCalls.push({
        name: toolName,
        ok: true,
        durationMs: Date.now() - startedAt,
      });
      return unwrapped;
    } catch (error) {
      toolCalls.push({
        name: toolName,
        ok: false,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  try {
    const result = await runner.run({
      code: params.code,
      limits: {
        timeoutMs: codeMode.timeoutMs,
        cpuTimeoutMs: codeMode.cpuTimeoutMs,
        memoryLimitMb: codeMode.memoryLimitMb,
        maxSourceBytes: codeMode.maxSourceBytes,
        maxLogBytes: codeMode.maxLogBytes,
        maxOutputBytes: codeMode.maxOutputBytes,
        maxConcurrentRuns: codeMode.maxConcurrentRuns,
      },
      bridge: {
        search: async (query: string, options?: CodeSearchOptions) => {
          consumeSearchBudget();
          if (typeof query !== 'string' || query.trim().length === 0) {
            throw new Error('tools.search requires a non-empty query string');
          }
          const { limit, tags, servers } = parseCodeSearchOptions(options);
          const startedAt = Date.now();
          try {
            const raw =
              tags !== undefined || servers !== undefined
                ? await deps.searchTools(query, limit, {
                    ...(tags !== undefined ? { tags } : {}),
                    ...(servers !== undefined ? { servers } : {}),
                  })
                : await deps.searchTools(query, limit);
            const unwrapped = unwrapToolCallResult(raw);
            assertResultWithinBytes(unwrapped, codeMode.maxToolResultBytes, 'search_tools');
            toolCalls.push({
              name: 'search_tools',
              ok: true,
              durationMs: Date.now() - startedAt,
            });
            return unwrapped;
          } catch (error) {
            toolCalls.push({
              name: 'search_tools',
              ok: false,
              durationMs: Date.now() - startedAt,
              error: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
        },
        describe: async (toolName: string) => {
          // Metadata only: describing a tool never runs it, so it does not consume the
          // tool-call budget and is allowed in execute_code_read as well.
          const startedAt = Date.now();
          try {
            if (typeof toolName !== 'string' || toolName.trim().length === 0) {
              throw new Error('tools.describe requires a non-empty toolName string');
            }
            if (isReservedStagingName(toolName) || RESERVED_META_TOOL_NAMES.has(toolName)) {
              throw new CodeSandboxError(
                'unauthorized',
                `Hub built-in tool '${toolName}' cannot be described or called from code mode`,
              );
            }
            if (!deps.describeTool) {
              throw new CodeSandboxError(
                'disabled',
                'tools.describe is not available on this route',
              );
            }
            const description = toCodeSandboxToolDescription(
              await deps.describeTool(toolName),
              toolName,
            );
            assertResultWithinBytes(description, codeMode.maxToolResultBytes, 'describe_tool');
            toolCalls.push({
              name: 'describe_tool',
              ok: true,
              durationMs: Date.now() - startedAt,
            });
            return description;
          } catch (error) {
            toolCalls.push({
              name: 'describe_tool',
              ok: false,
              durationMs: Date.now() - startedAt,
              error: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
        },
        call: async (
          toolName: string,
          args?: Record<string, unknown>,
          options?: CodeSandboxToolCallOptions,
        ) => {
          // Argument errors are script bugs, so they always reject, even with
          // `throwOnError: false`. Everything after this point is a call outcome.
          if (typeof toolName !== 'string' || toolName.trim().length === 0) {
            throw new Error('tools.call requires a non-empty toolName string');
          }
          const { timeoutMs: requestedTimeoutMs, throwOnError } = parseToolCallOptions(options);
          if (throwOnError) {
            return invokeTool(toolName, args, requestedTimeoutMs);
          }
          try {
            const value = await invokeTool(toolName, args, requestedTimeoutMs);
            return { ok: true, value } satisfies CodeSandboxToolCallOutcome;
          } catch (error) {
            return {
              ok: false,
              error: {
                kind: error instanceof CodeSandboxError ? error.kind : 'runtime_error',
                message: error instanceof Error ? error.message : String(error),
              },
            } satisfies CodeSandboxToolCallOutcome;
          }
        },
        // Read-only view of the run's budgets; deliberately consumes neither counter.
        budget: readBudget,
      },
    });

    const payload: CodeModeExecutionResponse = {
      value: result.value,
      logs: result.logs,
      ...(result.truncatedLogs ? { truncatedLogs: true } : {}),
      toolCalls,
    };

    return await maybeCompressToolResult(
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload),
          },
        ],
      },
      {
        serverName: 'mcphub',
        toolName: params.readOnly ? 'execute_code_read' : 'execute_code',
        group: deps.group,
      },
    );
  } catch (error) {
    const kind = error instanceof CodeSandboxError ? error.kind : 'runtime_error';
    const message = error instanceof Error ? error.message : String(error);
    const partial = error instanceof CodeSandboxError ? error.partial : undefined;
    const payload: CodeModeExecutionErrorResponse = {
      error: { kind, message },
      toolCalls,
      ...(partial !== undefined ? { partial } : {}),
    };
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify(payload),
        },
      ],
    };
  }
};
