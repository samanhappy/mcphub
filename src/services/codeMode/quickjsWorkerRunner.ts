/**
 * QuickJS-NG WebAssembly sandbox runner executed inside a Node.js `worker_threads` Worker.
 *
 * Isolation properties:
 * - Guest JS executes inside QuickJS-NG compiled to WebAssembly (`@jitl/quickjs-ng-wasmfile-release-sync`)
 *   with zero ambient Node/Web APIs (no `fs`, `net`, `process`, `fetch`, `require`, `import`, timers).
 * - Running WASM inside a worker thread keeps synchronous guest CPU loops off MCPHub's main
 *   event loop and allows hard termination via `worker.terminate()` on wall-clock timeout.
 * - Host `tools.search`, `tools.describe`, `tools.call`, and `tools.budget` calls bridge over a
 *   `MessagePort` back to the main thread, where they execute inside the caller's live `AsyncLocalStorage` (`RequestContextService` +
 *   `UserContextService`) and reuse the full MCPHub authorization stack.
 * - `tools.checkpoint(value)` serializes a value synchronously and posts it to the main thread
 *   immediately, so the latest checkpoint survives `worker.terminate()` and is attached to the
 *   run's error as `partial` whatever way the run fails.
 */

import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getCurrentModuleDir } from '../../utils/moduleDir.js';
import {
  CodeSandboxError,
  type CodeSandboxErrorKind,
  type CodeSandboxRunRequest,
  type CodeSandboxRunResult,
  type CodeSandboxRunner,
  type CodeSandboxToolCallOptions,
  type CodeSearchOptions,
} from './types.js';

export const resolvePackageFileUrl = (specifier: string): string => {
  const anchor =
    typeof __filename === 'string' && path.isAbsolute(__filename)
      ? __filename
      : path.join(getCurrentModuleDir(), 'package.json');
  const moduleRequire = createRequire(anchor);
  const resolved = moduleRequire.resolve(specifier);
  return pathToFileURL(resolved).href;
};

/**
 * Pure JavaScript worker script executed via `new Worker(WORKER_SOURCE, { eval: true })`.
 * Keeping the worker self-contained works identically under `node dist/index.js`, `tsx`,
 * and `ts-jest` without extra build-copy steps.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const port = parentPort;

(async () => {
  const {
    code,
    cpuTimeoutMs,
    memoryLimitMb,
    maxLogBytes,
    maxOutputBytes,
    quickjsModuleUrl,
    variantModuleUrl,
  } = workerData;

  const [quickjsMod, variantMod] = await Promise.all([
    import(quickjsModuleUrl),
    import(variantModuleUrl),
  ]);

  const variant = variantMod.default || variantMod;
  const QuickJS = await quickjsMod.newQuickJSWASMModuleFromVariant(variant);
  const runtime = QuickJS.newRuntime({
    memoryLimitBytes: memoryLimitMb * 1024 * 1024,
    maxStackSizeBytes: 512 * 1024,
  });

  let cumulativeCpuMs = 0;
  let sliceStart = 0;
  let cpuTimedOut = false;

  runtime.setInterruptHandler(() => {
    if (sliceStart > 0 && cumulativeCpuMs + (Date.now() - sliceStart) > cpuTimeoutMs) {
      cpuTimedOut = true;
      return true;
    }
    return false;
  });

  const vm = runtime.newContext();
  const logs = [];
  let logBytes = 0;
  let truncatedLogs = false;
  let nextRpcId = 1;
  const pendingRpcs = new Map();
  let settled = false;

  const formatLogArg = (val) => {
    if (typeof val === 'string') return val;
    try {
      const json = JSON.stringify(val);
      return json === undefined ? String(val) : json;
    } catch {
      return String(val);
    }
  };

  const pushLog = (level, args) => {
    const prefix = level === 'log' ? '' : '[' + level + '] ';
    const line = prefix + args.map(formatLogArg).join(' ');
    const bytes = Buffer.byteLength(line, 'utf8');
    if (logBytes + bytes > maxLogBytes) {
      truncatedLogs = true;
      return;
    }
    logBytes += bytes;
    logs.push(line);
  };

  const toQuickJsValue = (value) => {
    if (value === undefined) return vm.undefined;
    if (value === null) return vm.null;
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return vm.undefined;
    const jsonGlobal = vm.getProp(vm.global, 'JSON');
    const parseFn = vm.getProp(jsonGlobal, 'parse');
    const strHandle = vm.newString(serialized);
    const parsed = vm.callFunction(parseFn, jsonGlobal, strHandle);
    strHandle.dispose();
    parseFn.dispose();
    jsonGlobal.dispose();
    if (parsed.error) {
      const errDump = vm.dump(parsed.error);
      parsed.error.dispose();
      throw new Error('Failed to pass value into sandbox: ' + String(errDump));
    }
    return parsed.value;
  };

  // Error kinds the bridge rejects with (carried in the guest error's name), plus the worker's own
  // kinds, so an uncaught sandbox error keeps its documented kind.
  const GUEST_ERROR_KINDS = [
    'timeout',
    'cpu_timeout',
    'memory_limit',
    'call_budget_exceeded',
    'source_too_large',
    'output_too_large',
    'tool_result_too_large',
    'tool_timeout',
    'unknown_tool',
    'concurrency_limit',
    'unauthorized',
    'readonly_violation',
    'elicitation_unsupported',
    'disabled',
  ];

  const classifyGuestError = (errObj) => {
    if (cpuTimedOut) {
      return { kind: 'cpu_timeout', message: 'Script exceeded CPU time limit (' + cpuTimeoutMs + 'ms)' };
    }
    const name = errObj && typeof errObj === 'object' && typeof errObj.name === 'string' ? errObj.name : '';
    const message =
      errObj && typeof errObj === 'object' && typeof errObj.message === 'string'
        ? errObj.message
        : String(errObj);

    // Bridge rejections arrive as guest errors named after their sandbox error kind. Preserve
    // that kind when the script does not catch it, so the documented taxonomy holds instead of
    // collapsing every uncaught sandbox error into a generic runtime_error. This must run before
    // the message heuristics below: bridge messages embed tool names, so a tool called e.g.
    // 'ops-list_interrupted_jobs' would otherwise turn a tool_timeout into a cpu_timeout. Real
    // CPU interrupts are already identified by the cpuTimedOut flag above.
    if (GUEST_ERROR_KINDS.indexOf(name) !== -1) {
      return { kind: name, message: message || name };
    }
    if (/out of memory|memory limit/i.test(message) || name === 'InternalError' && /memory/i.test(message)) {
      return { kind: 'memory_limit', message: 'Script exceeded memory limit (' + memoryLimitMb + 'MB)' };
    }
    if (/interrupted/i.test(message)) {
      return { kind: 'cpu_timeout', message: 'Script exceeded CPU time limit (' + cpuTimeoutMs + 'ms)' };
    }
    if (name === 'SyntaxError') {
      return { kind: 'syntax_error', message: message || 'Syntax error in script' };
    }
    return { kind: 'runtime_error', message: message || 'Script execution failed' };
  };

  const pumpJobs = () => {
    while (!settled) {
      sliceStart = Date.now();
      const jobResult = runtime.executePendingJobs(50);
      cumulativeCpuMs += Date.now() - sliceStart;
      sliceStart = 0;

      if (jobResult.error) {
        const dumped = vm.dump(jobResult.error);
        jobResult.error.dispose();
        const classified = classifyGuestError(dumped);
        finishError(classified.kind, classified.message);
        return;
      }
      if (jobResult.value === 0) {
        break;
      }
    }
  };

  const cleanup = () => {
    for (const deferred of pendingRpcs.values()) {
      try {
        deferred.dispose();
      } catch {}
    }
    pendingRpcs.clear();
    try {
      vm.dispose();
    } catch {}
    try {
      runtime.dispose();
    } catch {}
    try {
      port.close();
    } catch {}
  };

  const finishOk = (value) => {
    if (settled) return;
    settled = true;
    try {
      const serialized = JSON.stringify(value === undefined ? null : value);
      if (serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > maxOutputBytes) {
        port.postMessage({
          type: 'error',
          kind: 'output_too_large',
          message: 'Script return value exceeded maximum output size (' + maxOutputBytes + ' bytes)',
          logs,
          truncatedLogs,
        });
      } else {
        port.postMessage({
          type: 'result',
          value: value === undefined ? null : value,
          logs,
          truncatedLogs,
        });
      }
    } catch (err) {
      port.postMessage({
        type: 'error',
        kind: 'runtime_error',
        message: 'Script return value could not be serialized: ' + (err && err.message ? err.message : String(err)),
        logs,
        truncatedLogs,
      });
    } finally {
      cleanup();
    }
  };

  const finishError = (kind, message) => {
    if (settled) return;
    settled = true;
    port.postMessage({ type: 'error', kind, message, logs, truncatedLogs });
    cleanup();
  };

  // Install console.*
  const consoleObj = vm.newObject();
  for (const level of ['log', 'info', 'warn', 'error']) {
    const fn = vm.newFunction(level, (...argHandles) => {
      const dumpedArgs = argHandles.map((h) => vm.dump(h));
      pushLog(level, dumpedArgs);
    });
    vm.setProp(consoleObj, level, fn);
    fn.dispose();
  }
  vm.setProp(vm.global, 'console', consoleObj);
  consoleObj.dispose();

  // Install tools.search, tools.describe, tools.call, and tools.budget
  const sendRpc = (method, payload) => {
    const rpcId = nextRpcId++;
    const deferred = vm.newPromise();
    pendingRpcs.set(rpcId, deferred);
    port.postMessage({ type: 'rpc', rpcId, method, payload });
    return deferred.handle;
  };

  const toolsObj = vm.newObject();
  const searchFn = vm.newFunction('search', (queryHandle, optionsHandle) => {
    const query = queryHandle ? vm.dump(queryHandle) : undefined;
    const options = optionsHandle ? vm.dump(optionsHandle) : undefined;
    return sendRpc('search', { query, options });
  });
  const describeFn = vm.newFunction('describe', (toolNameHandle) => {
    const toolName = toolNameHandle ? vm.dump(toolNameHandle) : undefined;
    return sendRpc('describe', { toolName });
  });
  const callFn = vm.newFunction('call', (toolNameHandle, argsHandle, optionsHandle) => {
    const toolName = toolNameHandle ? vm.dump(toolNameHandle) : undefined;
    const args = argsHandle ? vm.dump(argsHandle) : undefined;
    const options = optionsHandle ? vm.dump(optionsHandle) : undefined;
    return sendRpc('call', { toolName, args, options });
  });
  // Budget counters live on the host bridge, so reading them is an RPC like the others;
  // the bridge answers without touching either budget.
  const budgetFn = vm.newFunction('budget', () => sendRpc('budget', {}));
  // Synchronous: serialize and post now, so the value reaches the main thread even if the
  // worker is later terminated mid-await or interrupted mid-loop. An oversized value throws a
  // catchable output_too_large error and leaves the previous checkpoint in place.
  const checkpointFn = vm.newFunction('checkpoint', (valueHandle) => {
    if (settled) return;
    const value = valueHandle ? vm.dump(valueHandle) : undefined;
    let serialized;
    try {
      serialized = JSON.stringify(value === undefined ? null : value);
    } catch (err) {
      return {
        error: vm.newError({
          name: 'TypeError',
          message: 'tools.checkpoint value could not be serialized: ' + (err && err.message ? err.message : String(err)),
        }),
      };
    }
    if (serialized === undefined) serialized = 'null';
    if (Buffer.byteLength(serialized, 'utf8') > maxOutputBytes) {
      return {
        error: vm.newError({
          name: 'output_too_large',
          message: 'tools.checkpoint value exceeded maximum output size (' + maxOutputBytes + ' bytes); the previous checkpoint is kept',
        }),
      };
    }
    port.postMessage({ type: 'checkpoint', serialized });
  });
  vm.setProp(toolsObj, 'search', searchFn);
  vm.setProp(toolsObj, 'describe', describeFn);
  vm.setProp(toolsObj, 'call', callFn);
  vm.setProp(toolsObj, 'budget', budgetFn);
  vm.setProp(toolsObj, 'checkpoint', checkpointFn);
  searchFn.dispose();
  describeFn.dispose();
  callFn.dispose();
  budgetFn.dispose();
  checkpointFn.dispose();
  vm.setProp(vm.global, 'tools', toolsObj);
  toolsObj.dispose();

  // Freeze tools & console so guest code cannot tamper with the host bridge
  const freezeRes = vm.evalCode('Object.freeze(globalThis.tools); Object.freeze(globalThis.console);');
  if (freezeRes.error) {
    freezeRes.error.dispose();
  } else {
    freezeRes.value.dispose();
  }

  // Handle RPC replies from main thread
  port.on('message', (msg) => {
    if (settled || !msg || msg.type !== 'rpc_reply') return;
    const deferred = pendingRpcs.get(msg.rpcId);
    if (!deferred) return;
    pendingRpcs.delete(msg.rpcId);

    try {
      if (msg.ok) {
        const valHandle = toQuickJsValue(msg.value);
        deferred.resolve(valHandle);
        if (valHandle !== vm.undefined && valHandle !== vm.null) {
          valHandle.dispose();
        }
      } else {
        const errHandle = vm.newError({
          name: msg.errorKind || 'Error',
          message: msg.errorMessage || 'Tool call failed',
        });
        deferred.reject(errHandle);
        errHandle.dispose();
      }
    } catch (err) {
      const classified = classifyGuestError(err);
      finishError(classified.kind, classified.message);
      return;
    }

    pumpJobs();
  });

  // Compile and invoke the async function body
  const wrappedSource = '(async () => {\\n' + code + '\\n})';
  sliceStart = Date.now();
  const compileResult = vm.evalCode(wrappedSource, 'code-mode.js');
  cumulativeCpuMs += Date.now() - sliceStart;
  sliceStart = 0;

  if (compileResult.error) {
    const dumped = vm.dump(compileResult.error);
    compileResult.error.dispose();
    const classified = classifyGuestError(dumped);
    finishError(classified.kind, classified.message);
    return;
  }

  const fnHandle = compileResult.value;
  sliceStart = Date.now();
  const callResult = vm.callFunction(fnHandle, vm.undefined);
  cumulativeCpuMs += Date.now() - sliceStart;
  sliceStart = 0;
  fnHandle.dispose();

  if (callResult.error) {
    const dumped = vm.dump(callResult.error);
    callResult.error.dispose();
    const classified = classifyGuestError(dumped);
    finishError(classified.kind, classified.message);
    return;
  }

  const promiseHandle = callResult.value;
  const hostPromise = vm.resolvePromise(promiseHandle);
  promiseHandle.dispose();

  hostPromise.then(
    (resolved) => {
      if (settled) {
        if (resolved.error) resolved.error.dispose();
        else resolved.value.dispose();
        return;
      }
      if (resolved.error) {
        const dumped = vm.dump(resolved.error);
        resolved.error.dispose();
        const classified = classifyGuestError(dumped);
        finishError(classified.kind, classified.message);
      } else {
        const dumped = vm.dump(resolved.value);
        resolved.value.dispose();
        finishOk(dumped);
      }
    },
    (err) => {
      const classified = classifyGuestError(err);
      finishError(classified.kind, classified.message);
    },
  );

  pumpJobs();
})().catch((err) => {
  try {
    parentPort.postMessage({
      type: 'error',
      kind: 'runtime_error',
      message: err && err.message ? err.message : String(err),
      logs: [],
      truncatedLogs: false,
    });
  } catch {}
});
`;

interface WorkerRpcMessage {
  type: 'rpc';
  rpcId: number;
  method: 'search' | 'describe' | 'call' | 'budget';
  payload: Record<string, unknown>;
}

interface WorkerResultMessage {
  type: 'result';
  value: unknown;
  logs: string[];
  truncatedLogs: boolean;
}

interface WorkerErrorMessage {
  type: 'error';
  kind: CodeSandboxErrorKind;
  message: string;
  logs: string[];
  truncatedLogs: boolean;
}

interface WorkerCheckpointMessage {
  type: 'checkpoint';
  /** JSON text of the checkpointed value, already checked against `maxOutputBytes`. */
  serialized: string;
}

type WorkerMessage =
  | WorkerRpcMessage
  | WorkerResultMessage
  | WorkerErrorMessage
  | WorkerCheckpointMessage;

export class QuickJsWorkerSandboxRunner implements CodeSandboxRunner {
  private activeRuns = 0;
  private readonly quickjsModuleUrl: string;
  private readonly variantModuleUrl: string;

  constructor() {
    this.quickjsModuleUrl = resolvePackageFileUrl('quickjs-emscripten');
    this.variantModuleUrl = resolvePackageFileUrl('@jitl/quickjs-ng-wasmfile-release-sync');
  }

  public async run(request: CodeSandboxRunRequest): Promise<CodeSandboxRunResult> {
    const { code, limits, bridge } = request;

    if (Buffer.byteLength(code, 'utf8') > limits.maxSourceBytes) {
      throw new CodeSandboxError(
        'source_too_large',
        `Script source exceeds maximum allowed size (${limits.maxSourceBytes} bytes)`,
      );
    }

    if (this.activeRuns >= limits.maxConcurrentRuns) {
      throw new CodeSandboxError(
        'concurrency_limit',
        `Too many concurrent code-mode executions (limit: ${limits.maxConcurrentRuns})`,
      );
    }

    this.activeRuns += 1;

    try {
      return await this.runInWorker(code, limits, bridge);
    } finally {
      this.activeRuns = Math.max(0, this.activeRuns - 1);
    }
  }

  private runInWorker(
    code: string,
    limits: CodeSandboxRunRequest['limits'],
    bridge: CodeSandboxRunRequest['bridge'],
  ): Promise<CodeSandboxRunResult> {
    return new Promise<CodeSandboxRunResult>((resolve, reject) => {
      let settled = false;
      // Only the latest checkpoint is kept, as JSON text; it is parsed only if the run fails.
      let latestCheckpoint: string | undefined;

      const worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: {
          code,
          cpuTimeoutMs: limits.cpuTimeoutMs,
          memoryLimitMb: limits.memoryLimitMb,
          maxLogBytes: limits.maxLogBytes,
          maxOutputBytes: limits.maxOutputBytes,
          quickjsModuleUrl: this.quickjsModuleUrl,
          variantModuleUrl: this.variantModuleUrl,
        },
      });

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(wallTimer);
        void worker.terminate();
        fn();
      };

      // Every failure path goes through here so the checkpoint is attached however the run ends.
      const fail = (kind: CodeSandboxErrorKind, message: string) => {
        // The worker produced this text with JSON.stringify, so it always parses.
        const partial: unknown =
          latestCheckpoint === undefined ? undefined : JSON.parse(latestCheckpoint);
        finish(() => reject(new CodeSandboxError(kind, message, { partial })));
      };

      const wallTimer = setTimeout(() => {
        fail('timeout', `Script execution timed out after ${limits.timeoutMs}ms`);
      }, limits.timeoutMs);

      worker.on('message', (msg: WorkerMessage) => {
        if (settled || !msg) return;

        if (msg.type === 'checkpoint') {
          latestCheckpoint = msg.serialized;
          return;
        }

        if (msg.type === 'rpc') {
          void (async () => {
            try {
              let value: unknown;
              if (msg.method === 'budget') {
                value = await bridge.budget();
              } else if (msg.method === 'search') {
                const query = typeof msg.payload?.query === 'string' ? msg.payload.query : '';
                value = await bridge.search(
                  query,
                  msg.payload?.options as CodeSearchOptions | undefined,
                );
              } else if (msg.method === 'describe') {
                // Pass the name through unvalidated; the bridge rejects a non-string catchably.
                value = await bridge.describe(msg.payload?.toolName as string);
              } else {
                const toolName =
                  typeof msg.payload?.toolName === 'string' ? msg.payload.toolName : '';
                const args =
                  msg.payload?.args && typeof msg.payload.args === 'object'
                    ? (msg.payload.args as Record<string, unknown>)
                    : undefined;
                // Pass per-call options through unvalidated; the bridge validates them so
                // a bad value surfaces as a catchable guest error rather than a dropped knob.
                const options =
                  msg.payload?.options && typeof msg.payload.options === 'object'
                    ? (msg.payload.options as CodeSandboxToolCallOptions)
                    : undefined;
                value = await bridge.call(toolName, args, options);
              }
              if (!settled) {
                worker.postMessage({ type: 'rpc_reply', rpcId: msg.rpcId, ok: true, value });
              }
            } catch (err) {
              if (!settled) {
                const errorKind =
                  err instanceof CodeSandboxError ? err.kind : 'runtime_error';
                const errorMessage = err instanceof Error ? err.message : String(err);
                worker.postMessage({
                  type: 'rpc_reply',
                  rpcId: msg.rpcId,
                  ok: false,
                  errorKind,
                  errorMessage,
                });
              }
            }
          })();
          return;
        }

        if (msg.type === 'result') {
          finish(() =>
            resolve({
              value: msg.value,
              logs: msg.logs,
              truncatedLogs: msg.truncatedLogs,
            }),
          );
          return;
        }

        if (msg.type === 'error') {
          fail(msg.kind, msg.message);
        }
      });

      worker.on('error', (err) => {
        fail(
          'runtime_error',
          `Sandbox worker error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });

      worker.on('exit', (exitCode) => {
        if (!settled) {
          fail('runtime_error', `Sandbox worker exited unexpectedly with code ${exitCode}`);
        }
      });
    });
  }
}

let defaultRunner: CodeSandboxRunner | undefined;

export const getDefaultCodeSandboxRunner = (): CodeSandboxRunner => {
  defaultRunner ??= new QuickJsWorkerSandboxRunner();
  return defaultRunner;
};
