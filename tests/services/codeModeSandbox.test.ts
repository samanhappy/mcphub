import {
  QuickJsWorkerSandboxRunner,
  resolvePackageFileUrl,
} from '../../src/services/codeMode/quickjsWorkerRunner.js';
import {
  isToolReadOnly,
  parseToolCallOptions,
  parseToolCallTimeoutMs,
  toCodeSandboxToolDescription,
  unwrapToolCallResult,
} from '../../src/services/codeMode/codeModeService.js';
import { generateToolTypeScriptSignature } from '../../src/services/codeMode/tsSignature.js';
import {
  CODE_MODE_LIMIT_BOUNDS,
  CodeSandboxError,
  DEFAULT_CODE_MODE_CONFIG,
  normalizeCodeModeConfig,
  parseCodeModeInteger,
  type CodeSandboxBridge,
} from '../../src/services/codeMode/types.js';

const baseLimits = {
  timeoutMs: 10_000,
  cpuTimeoutMs: 2_000,
  memoryLimitMb: 32,
  maxSourceBytes: DEFAULT_CODE_MODE_CONFIG.maxSourceBytes,
  maxLogBytes: 1_024,
  maxOutputBytes: 4_096,
  maxConcurrentRuns: 2,
};

const noopBudget = () => ({
  calls: { used: 0, limit: 20, remaining: 20 },
  searches: { used: 0, limit: 10, remaining: 10 },
  elapsedMs: 0,
  remainingMs: 10_000,
});

const noopBridge: CodeSandboxBridge = {
  budget: noopBudget,
  search: async () => [],
  describe: async (name) => ({
    name,
    description: '',
    inputSchema: { type: 'object' },
    signature: `await tools.call(${JSON.stringify(name)}, args?: Record<string, unknown>): Promise<unknown>`,
  }),
  call: async () => ({}),
};

describe('QuickJsWorkerSandboxRunner', () => {
  const runner = new QuickJsWorkerSandboxRunner();

  it('executes async JS, bridges tools.search and tools.call, and captures logs', async () => {
    const seenCalls: Array<{ name: string; args: unknown }> = [];
    const bridge: CodeSandboxBridge = {
      ...noopBridge,
      search: async (query, options) => ({
        tools: [{ name: 'github-list_prs', query, limit: options?.limit ?? 10 }],
      }),
      call: async (name, args) => {
        seenCalls.push({ name, args });
        if (name === 'github-list_prs') {
          return [
            { number: 1, title: 'Fix A', sha: 'aaa' },
            { number: 2, title: 'Fix B', sha: 'bbb' },
          ];
        }
        if (name === 'github-status') {
          return { state: (args as any)?.sha === 'bbb' ? 'failure' : 'success' };
        }
        throw new Error(`Unknown tool: ${name}`);
      },
    };

    const result = await runner.run({
      code: `
        const hits = await tools.search("pull requests", { limit: 3 });
        const prs = await tools.call("github-list_prs", { state: "open" });
        const failing = [];
        for (const pr of prs) {
          const st = await tools.call("github-status", { sha: pr.sha });
          if (st.state === "failure") failing.push({ number: pr.number, title: pr.title });
        }
        console.log("hits", hits.tools.length);
        console.warn("failing", failing.length);
        return failing;
      `,
      limits: baseLimits,
      bridge,
    });

    expect(result.value).toEqual([{ number: 2, title: 'Fix B' }]);
    expect(result.logs).toEqual(['hits 1', '[warn] failing 1']);
    expect(result.truncatedLogs).toBe(false);
    expect(seenCalls).toHaveLength(3);
  });

  it('forwards per-call options to the bridge and lets a script catch a rejected call', async () => {
    const seenCalls: Array<{ name: string; args?: unknown; options?: unknown }> = [];
    const bridge: CodeSandboxBridge = {
      ...noopBridge,
      search: async () => [],
      call: async (name, args, options) => {
        seenCalls.push({ name, args, options });
        if (name === 'demo-hang') {
          throw new CodeSandboxError(
            'tool_timeout',
            "Tool 'demo-hang' did not respond within 50ms",
          );
        }
        return { ok: true };
      },
    };

    const result = await runner.run({
      code: `
        let caught = "";
        try {
          await tools.call("demo-hang", {}, { timeoutMs: 50 });
        } catch (e) {
          caught = e.name + ":" + e.message;
        }
        const next = await tools.call("demo-echo", { a: 1 }, { timeoutMs: 250 });
        return { caught, next };
      `,
      limits: baseLimits,
      bridge,
    });

    const value = result.value as { caught: string; next: unknown };
    expect(value.caught).toMatch(/^tool_timeout:.*did not respond within 50ms/);
    expect(value.next).toEqual({ ok: true });
    expect(seenCalls).toEqual([
      { name: 'demo-hang', args: {}, options: { timeoutMs: 50 } },
      { name: 'demo-echo', args: { a: 1 }, options: { timeoutMs: 250 } },
    ]);
  });

  it('forwards raw search options from sandbox code to the bridge for central validation and budget accounting', async () => {
    const search = jest.fn(async () => []);

    const result = await runner.run({
      code: `
        await tools.search('pull requests', { limit: 3, tags: ['source'], servers: ['github'] });
        await tools.search('pull requests', { tags: [] });
        await tools.search('pull requests', { limit: '3', tags: [] });
        await tools.search('pull requests', ['source']);
        await tools.search('pull requests', { tag: 'source' });
        return 'ok';
      `,
      limits: baseLimits,
      bridge: { ...noopBridge, search },
    });

    expect(result.value).toBe('ok');
    expect(search.mock.calls).toEqual([
      ['pull requests', { limit: 3, tags: ['source'], servers: ['github'] }],
      ['pull requests', { tags: [] }],
      ['pull requests', { limit: '3', tags: [] }],
      ['pull requests', ['source']],
      ['pull requests', { tag: 'source' }],
    ]);
  });

  it('forwards raw call options to the bridge so non-object values can be rejected there', async () => {
    const call = jest.fn(async () => ({}));

    const result = await runner.run({
      code: `
        await tools.call('demo-echo', {}, { throwOnError: false });
        await tools.call('demo-echo', {}, 'bogus');
        await tools.call('demo-echo', {}, null);
        await tools.call('demo-echo', {});
        return 'ok';
      `,
      limits: baseLimits,
      bridge: { ...noopBridge, call },
    });

    expect(result.value).toBe('ok');
    expect(call.mock.calls).toEqual([
      ['demo-echo', {}, { throwOnError: false }],
      ['demo-echo', {}, 'bogus'],
      ['demo-echo', {}, null],
      ['demo-echo', {}, undefined],
    ]);
  });

  it('classifies an uncaught tool_error rejection as tool_error', async () => {
    const bridge: CodeSandboxBridge = {
      ...noopBridge,
      search: async () => [],
      call: async () => {
        throw new CodeSandboxError('tool_error', '400 Bad Request');
      },
    };

    await expect(
      runner.run({
        code: `return await tools.call("demo-fail", {});`,
        limits: baseLimits,
        bridge,
      }),
    ).rejects.toMatchObject({ kind: 'tool_error', message: '400 Bad Request' });
  });

  it('bridges tools.describe, lets a script catch unknown_tool, and keeps its kind when uncaught', async () => {
    const describe = jest.fn(async (name: string) => {
      if (name !== 'github-list_issues') {
        throw new CodeSandboxError('unknown_tool', `Tool '${name}' not found or not available`);
      }
      return {
        name,
        description: 'List issues',
        inputSchema: {
          type: 'object',
          properties: { repo: { type: 'string' } },
          required: ['repo'],
        },
        signature: generateToolTypeScriptSignature(name, {
          type: 'object',
          properties: { repo: { type: 'string' } },
          required: ['repo'],
        }),
      };
    });

    const result = await runner.run({
      code: `
        const described = await tools.describe("github-list_issues");
        let missing;
        try {
          await tools.describe("other-secret");
        } catch (e) {
          missing = { name: e.name, message: e.message };
        }
        return { described, missing };
      `,
      limits: baseLimits,
      bridge: { ...noopBridge, describe },
    });

    expect(describe.mock.calls).toEqual([['github-list_issues'], ['other-secret']]);
    expect(result.value).toEqual({
      described: {
        name: 'github-list_issues',
        description: 'List issues',
        inputSchema: {
          type: 'object',
          properties: { repo: { type: 'string' } },
          required: ['repo'],
        },
        signature:
          'await tools.call("github-list_issues", args: { repo: string }): Promise<unknown>',
      },
      missing: { name: 'unknown_tool', message: "Tool 'other-secret' not found or not available" },
    });

    await expect(
      runner.run({
        code: `return await tools.describe("other-secret");`,
        limits: baseLimits,
        bridge: { ...noopBridge, describe },
      }),
    ).rejects.toMatchObject({ kind: 'unknown_tool' });
  });

  it('keeps the documented error kind for an uncaught sandbox error', async () => {
    const bridge: CodeSandboxBridge = {
      ...noopBridge,
      search: async () => [],
      call: async () => ({ ok: true }),
    };

    await expect(
      runner.run({
        code: `
          const err = new Error("Tool 'demo-hang' did not respond within 50ms");
          err.name = "tool_timeout";
          throw err;
        `,
        limits: baseLimits,
        bridge,
      }),
    ).rejects.toMatchObject({ kind: 'tool_timeout' });
  });

  it('classifies an uncaught bridge rejection by its kind, not by text in its message', async () => {
    // The tool name lands in the message; "interrupted" must not be read as a CPU interrupt.
    const bridge: CodeSandboxBridge = {
      ...noopBridge,
      search: async () => [],
      call: async () => {
        throw new CodeSandboxError(
          'tool_timeout',
          "Tool 'ops-list_interrupted_jobs' did not respond within 50ms",
        );
      },
    };

    await expect(
      runner.run({
        code: `return await tools.call("ops-list_interrupted_jobs", {});`,
        limits: baseLimits,
        bridge,
      }),
    ).rejects.toMatchObject({
      kind: 'tool_timeout',
      message: expect.stringContaining('ops-list_interrupted_jobs'),
    });
  });

  it('exposes zero ambient Node/Web capabilities and freezes tools/console', async () => {
    const result = await runner.run({
      code: `
        let mutated = false;
        try { tools.call = () => "hacked"; } catch {}
        try { tools.describe = () => "hacked"; } catch {}
        mutated =
          typeof tools.call !== "function" ||
          tools.call.toString().includes("hacked") ||
          typeof tools.describe !== "function" ||
          tools.describe.toString().includes("hacked");
        return {
          hasFetch: typeof fetch !== "undefined",
          hasProcess: typeof process !== "undefined",
          hasRequire: typeof require !== "undefined",
          hasBuffer: typeof Buffer !== "undefined",
          hasSetTimeout: typeof setTimeout !== "undefined",
          hasFs: typeof fs !== "undefined",
          toolsFrozen: Object.isFrozen(tools),
          consoleFrozen: Object.isFrozen(console),
          mutated,
        };
      `,
      limits: baseLimits,
      bridge: noopBridge,
    });

    expect(result.value).toEqual({
      hasFetch: false,
      hasProcess: false,
      hasRequire: false,
      hasBuffer: false,
      hasSetTimeout: false,
      hasFs: false,
      toolsFrozen: true,
      consoleFrozen: true,
      mutated: false,
    });
  });

  it('bridges tools.budget() to the host and keeps it on the frozen tools object', async () => {
    let budgetReads = 0;
    const bridge: CodeSandboxBridge = {
      ...noopBridge,
      search: async () => [],
      call: async () => ({ ok: true }),
      budget: () => {
        budgetReads += 1;
        return {
          calls: { used: 3, limit: 20, remaining: 17 },
          searches: { used: 1, limit: 10, remaining: 9 },
          elapsedMs: 42,
          remainingMs: 9_958,
        };
      },
    };

    const result = await runner.run({
      code: `
        try { tools.budget = () => "hacked"; } catch {}
        const snapshot = await tools.budget();
        return { snapshot, keys: Object.keys(tools).sort() };
      `,
      limits: baseLimits,
      bridge,
    });

    expect(result.value).toEqual({
      snapshot: {
        calls: { used: 3, limit: 20, remaining: 17 },
        searches: { used: 1, limit: 10, remaining: 9 },
        elapsedMs: 42,
        remainingMs: 9_958,
      },
      keys: ['budget', 'call', 'checkpoint', 'describe', 'search'],
    });
    expect(budgetReads).toBe(1);
  });

  it('aborts infinite loops via cpuTimeoutMs without blocking the main event loop', async () => {
    let eventLoopTicks = 0;
    const ticker = setInterval(() => {
      eventLoopTicks += 1;
    }, 20);

    try {
      await expect(
        runner.run({
          code: 'while (true) {}',
          limits: { ...baseLimits, cpuTimeoutMs: 250, timeoutMs: 5_000 },
          bridge: noopBridge,
        }),
      ).rejects.toMatchObject({
        name: 'CodeSandboxError',
        kind: 'cpu_timeout',
      });
      expect(eventLoopTicks).toBeGreaterThan(0);
    } finally {
      clearInterval(ticker);
    }
  });

  it('enforces wall-clock timeoutMs when an upstream call hangs', async () => {
    const hangingBridge: CodeSandboxBridge = {
      ...noopBridge,
      search: async () => new Promise(() => {}),
      call: async () => new Promise(() => {}),
    };

    await expect(
      runner.run({
        code: 'return await tools.call("hanging", {});',
        limits: { ...baseLimits, timeoutMs: 500, cpuTimeoutMs: 2_000 },
        bridge: hangingBridge,
      }),
    ).rejects.toMatchObject({
      name: 'CodeSandboxError',
      kind: 'timeout',
    });
  });

  it('enforces memoryLimitMb on excessive allocations', async () => {
    await expect(
      runner.run({
        code: `
          const items = [];
          for (let i = 0; i < 500000; i++) {
            items.push({ i, payload: "item-" + i + "-" + "x".repeat(32) });
          }
          return items.length;
        `,
        limits: { ...baseLimits, memoryLimitMb: 8 },
        bridge: noopBridge,
      }),
    ).rejects.toMatchObject({
      name: 'CodeSandboxError',
      kind: 'memory_limit',
    });
  });

  it('enforces maxSourceBytes, maxOutputBytes, maxLogBytes, and syntax_error', async () => {
    await expect(
      runner.run({
        code: 'a'.repeat(500),
        limits: { ...baseLimits, maxSourceBytes: 256 },
        bridge: noopBridge,
      }),
    ).rejects.toMatchObject({ kind: 'source_too_large' });

    await expect(
      runner.run({
        code: 'return "x".repeat(2048);',
        limits: { ...baseLimits, maxOutputBytes: 1_024 },
        bridge: noopBridge,
      }),
    ).rejects.toMatchObject({ kind: 'output_too_large' });

    await expect(
      runner.run({
        code: 'const = ;',
        limits: baseLimits,
        bridge: noopBridge,
      }),
    ).rejects.toMatchObject({ kind: 'syntax_error' });

    const truncated = await runner.run({
      code: `
        for (let i = 0; i < 50; i++) console.log("line-" + i + "-" + "z".repeat(40));
        return "ok";
      `,
      limits: { ...baseLimits, maxLogBytes: 256 },
      bridge: noopBridge,
    });
    expect(truncated.value).toBe('ok');
    expect(truncated.truncatedLogs).toBe(true);
    expect(truncated.logs.length).toBeLessThan(50);
  });

  describe('tools.checkpoint', () => {
    const hangingBridge: CodeSandboxBridge = {
      search: async () => new Promise(() => {}),
      call: async () => new Promise(() => {}),
    };

    const rejectionOf = async (promise: Promise<unknown>): Promise<CodeSandboxError> => {
      try {
        await promise;
      } catch (error) {
        expect(error).toBeInstanceOf(CodeSandboxError);
        return error as CodeSandboxError;
      }
      throw new Error('Expected the run to reject');
    };

    it('is a frozen, synchronous member of tools', async () => {
      const result = await runner.run({
        code: `
          let replaced = false;
          try { tools.checkpoint = () => "hacked"; } catch {}
          replaced = tools.checkpoint.toString().includes("hacked");
          return { type: typeof tools.checkpoint, ret: tools.checkpoint({ a: 1 }), replaced };
        `,
        limits: baseLimits,
        bridge: noopBridge,
      });
      // No `ret` key: checkpoint returns undefined synchronously, which JSON drops.
      expect(result.value).toEqual({ type: 'function', replaced: false });
    });

    it('survives a wall-clock timeout while awaiting a call that never settles', async () => {
      const error = await rejectionOf(
        runner.run({
          code: `
            tools.checkpoint({ done: ["a", "b"], step: 2 });
            await tools.call("hanging", {});
            return "unreachable";
          `,
          limits: { ...baseLimits, timeoutMs: 500 },
          bridge: hangingBridge,
        }),
      );
      expect(error.kind).toBe('timeout');
      expect(error.partial).toEqual({ done: ['a', 'b'], step: 2 });
    });

    it('survives a CPU interrupt', async () => {
      const error = await rejectionOf(
        runner.run({
          code: `
            tools.checkpoint("before-loop");
            while (true) {}
          `,
          limits: { ...baseLimits, cpuTimeoutMs: 250, timeoutMs: 5_000 },
          bridge: noopBridge,
        }),
      );
      expect(error.kind).toBe('cpu_timeout');
      expect(error.partial).toBe('before-loop');
    });

    it('is attached to an uncaught runtime error', async () => {
      const error = await rejectionOf(
        runner.run({
          code: `
            const rows = await tools.call("rows", {});
            tools.checkpoint({ rows });
            throw new Error("parse failed");
          `,
          limits: baseLimits,
          bridge: { ...noopBridge, call: async () => [1, 2, 3] },
        }),
      );
      expect(error.kind).toBe('runtime_error');
      expect(error.message).toBe('parse failed');
      expect(error.partial).toEqual({ rows: [1, 2, 3] });
    });

    it('keeps only the latest checkpoint', async () => {
      const error = await rejectionOf(
        runner.run({
          code: `
            for (let i = 1; i <= 5; i++) tools.checkpoint({ i });
            throw new Error("boom");
          `,
          limits: baseLimits,
          bridge: noopBridge,
        }),
      );
      expect(error.partial).toEqual({ i: 5 });
    });

    it('treats undefined as null so a checkpoint is still reported', async () => {
      const error = await rejectionOf(
        runner.run({
          code: `tools.checkpoint(); throw new Error("boom");`,
          limits: baseLimits,
          bridge: noopBridge,
        }),
      );
      expect(error.partial).toBeNull();
    });

    it('throws a catchable output_too_large for an oversized value and keeps the previous one', async () => {
      const error = await rejectionOf(
        runner.run({
          code: `
            tools.checkpoint({ small: true });
            let caught = "";
            try {
              tools.checkpoint("x".repeat(2048));
            } catch (e) {
              caught = e.name;
            }
            if (caught !== "output_too_large") throw new Error("not caught: " + caught);
            await tools.call("hanging", {});
          `,
          limits: { ...baseLimits, maxOutputBytes: 1_024, timeoutMs: 500 },
          bridge: hangingBridge,
        }),
      );
      expect(error.kind).toBe('timeout');
      expect(error.partial).toEqual({ small: true });
    });

    it('reports output_too_large when an oversized checkpoint is not caught', async () => {
      const error = await rejectionOf(
        runner.run({
          code: `tools.checkpoint(1); tools.checkpoint("x".repeat(2048));`,
          limits: { ...baseLimits, maxOutputBytes: 1_024 },
          bridge: noopBridge,
        }),
      );
      expect(error.kind).toBe('output_too_large');
      expect(error.message).toMatch(/tools\.checkpoint.*1024 bytes/);
      expect(error.partial).toBe(1);
    });

    it('is not returned when the run succeeds', async () => {
      const result = await runner.run({
        code: `tools.checkpoint({ partial: true }); return { final: true };`,
        limits: baseLimits,
        bridge: noopBridge,
      });
      expect(result).toEqual({ value: { final: true }, logs: [], truncatedLogs: false });
    });

    it('leaves partial unset on failures without a checkpoint', async () => {
      const error = await rejectionOf(
        runner.run({
          code: `throw new Error("boom");`,
          limits: baseLimits,
          bridge: noopBridge,
        }),
      );
      expect(error.partial).toBeUndefined();
    });
  });

  it('enforces maxConcurrentRuns', async () => {
    let releaseFirst!: () => void;
    let signalFirstCall!: () => void;
    const firstCallStarted = new Promise<void>((resolve) => {
      signalFirstCall = resolve;
    });
    const blockingBridge: CodeSandboxBridge = {
      ...noopBridge,
      search: async () => [],
      call: async () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve({ done: true });
          signalFirstCall();
        }),
    };

    const firstRun = runner.run({
      code: 'return await tools.call("wait", {});',
      limits: { ...baseLimits, maxConcurrentRuns: 1 },
      bridge: blockingBridge,
    });

    try {
      await Promise.race([firstCallStarted, firstRun]);
      await expect(
        runner.run({
          code: 'return 1;',
          limits: { ...baseLimits, maxConcurrentRuns: 1 },
          bridge: noopBridge,
        }),
      ).rejects.toMatchObject({
        name: 'CodeSandboxError',
        kind: 'concurrency_limit',
      });
    } finally {
      releaseFirst?.();
    }

    const res = await firstRun;
    expect(res.value).toEqual({ done: true });
  });
});

describe('Code Mode defaults and bounds', () => {
  it('fills unset limits with the documented defaults', () => {
    expect(normalizeCodeModeConfig({})).toEqual({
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
    });
  });

  it('accepts a wall-clock timeout up to 300000ms and rejects anything above it', () => {
    expect(CODE_MODE_LIMIT_BOUNDS.timeoutMs.max).toBe(300_000);
    expect(parseCodeModeInteger(300_000, 'timeoutMs')).toBe(300_000);
    expect(parseCodeModeInteger(300_001, 'timeoutMs')).toBeUndefined();
  });

  it('keeps every default inside its own bounds', () => {
    for (const [field, { min, max }] of Object.entries(CODE_MODE_LIMIT_BOUNDS)) {
      const value = DEFAULT_CODE_MODE_CONFIG[field as keyof typeof CODE_MODE_LIMIT_BOUNDS];
      expect(value).toBeGreaterThanOrEqual(min);
      expect(value).toBeLessThanOrEqual(max);
    }
  });
});

describe('Code Mode helpers', () => {
  it('gives every describe failure the same kind and message so a policy denial is not detectable', () => {
    // The two shapes describe_tool actually produces: withToolPolicy's plain-text denial, and the
    // JSON not-found answer for missing or out-of-scope tools.
    const policyDenied = {
      isError: true,
      content: [{ type: 'text', text: 'Error: Tool not available: vault-read_secret' }],
    };
    const notFound = {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: "Tool 'vault-read_secret' not found or not available" }),
        },
      ],
    };
    const failureOf = (result: unknown) => {
      try {
        toCodeSandboxToolDescription(result, 'vault-read_secret');
      } catch (error) {
        return { kind: (error as CodeSandboxError).kind, message: (error as Error).message };
      }
      throw new Error('expected toCodeSandboxToolDescription to throw');
    };

    const expected = {
      kind: 'unknown_tool',
      message: "Tool 'vault-read_secret' not found or not available",
    };
    expect(failureOf(policyDenied)).toEqual(expected);
    expect(failureOf(notFound)).toEqual(expected);
    expect(failureOf(undefined)).toEqual(expected);
  });

  it('evaluates isToolReadOnly with MCP-spec semantics', () => {
    expect(isToolReadOnly({ annotations: { readOnlyHint: true } })).toBe(true);
    expect(isToolReadOnly({ annotations: { readOnlyHint: true, destructiveHint: false } })).toBe(
      true,
    );
    expect(isToolReadOnly({ annotations: { readOnlyHint: true, destructiveHint: true } })).toBe(
      false,
    );
    expect(isToolReadOnly({ annotations: { readOnlyHint: false } })).toBe(false);
    expect(isToolReadOnly({ annotations: {} })).toBe(false);
    expect(isToolReadOnly(undefined)).toBe(false);
  });

  it('unwraps MCP CallToolResult values consistently', () => {
    expect(() =>
      unwrapToolCallResult({
        isError: true,
        content: [{ type: 'text', text: 'permission denied' }],
      }),
    ).toThrow('permission denied');
    expect(() =>
      unwrapToolCallResult({
        isError: true,
        content: [{ type: 'text', text: 'permission denied' }],
      }),
    ).toThrow(expect.objectContaining({ kind: 'tool_error' }));

    expect(
      unwrapToolCallResult({
        structuredContent: { ok: true, items: [1, 2] },
        content: [{ type: 'text', text: 'ignored' }],
      }),
    ).toEqual({ ok: true, items: [1, 2] });

    expect(
      unwrapToolCallResult({
        content: [{ type: 'text', text: '{"count":3}' }],
      }),
    ).toEqual({ count: 3 });

    expect(
      unwrapToolCallResult({
        content: [{ type: 'text', text: 'plain text' }],
      }),
    ).toBe('plain text');

    const binary = { content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }] };
    expect(unwrapToolCallResult(binary)).toBe(binary);
  });

  it('generates readable TypeScript signatures from JSON Schema', () => {
    const sig = generateToolTypeScriptSignature('github-list_pull_requests', {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
        labels: { type: 'array', items: { type: 'string' } },
      },
      required: ['owner', 'repo'],
    });

    expect(sig).toBe(
      'await tools.call("github-list_pull_requests", args: { owner: string; repo: string; state?: "open" | "closed" | "all"; labels?: string[] }): Promise<unknown>',
    );

    const emptySig = generateToolTypeScriptSignature('ping', { type: 'object' });
    expect(emptySig).toBe(
      'await tools.call("ping", args?: Record<string, unknown>): Promise<unknown>',
    );
  });

  it('resolves sandbox packages relative to the installed module even from a different cwd', () => {
    const originalCwd = process.cwd;
    process.cwd = () => '/tmp';
    try {
      const quickjsUrl = resolvePackageFileUrl('quickjs-emscripten');
      const variantUrl = resolvePackageFileUrl('@jitl/quickjs-ng-wasmfile-release-sync');
      expect(quickjsUrl).toMatch(/^file:\/\/.*quickjs-emscripten/);
      expect(variantUrl).toMatch(/^file:\/\/.*quickjs-ng-wasmfile-release-sync/);
    } finally {
      process.cwd = originalCwd;
    }
  });

  it('preserves CodeSandboxError kind', () => {
    const err = new CodeSandboxError('readonly_violation', 'blocked');
    expect(err.kind).toBe('readonly_violation');
    expect(err.message).toBe('blocked');
    expect(err.partial).toBeUndefined();

    const withPartial = new CodeSandboxError('timeout', 'slow', { partial: { step: 3 } });
    expect(withPartial.partial).toEqual({ step: 3 });
  });

  it('validates per-call timeout options', () => {
    expect(parseToolCallTimeoutMs(undefined)).toBeUndefined();
    expect(parseToolCallTimeoutMs({})).toBeUndefined();
    expect(parseToolCallTimeoutMs({ timeoutMs: 250.7 })).toBe(250);
    expect(() => parseToolCallTimeoutMs({ timeoutMs: 0 })).toThrow(/positive number/);
    expect(() => parseToolCallTimeoutMs({ timeoutMs: -5 })).toThrow(/positive number/);
    expect(() => parseToolCallTimeoutMs({ timeoutMs: '500' as any })).toThrow(/positive number/);
  });

  it('validates tools.call options and rejects unknown keys', () => {
    expect(parseToolCallOptions(undefined)).toEqual({ throwOnError: true });
    expect(parseToolCallOptions({})).toEqual({ throwOnError: true });
    expect(parseToolCallOptions({ throwOnError: true })).toEqual({ throwOnError: true });
    expect(parseToolCallOptions({ throwOnError: false, timeoutMs: 250.7 })).toEqual({
      timeoutMs: 250,
      throwOnError: false,
    });
    expect(() => parseToolCallOptions({ throwOnError: 'false' })).toThrow(
      'tools.call option throwOnError must be a boolean',
    );
    expect(() => parseToolCallOptions({ throwOnError: 0 })).toThrow(/must be a boolean/);
    expect(() => parseToolCallOptions({ throwOnEror: false })).toThrow(
      'Unknown tools.call option(s): throwOnEror',
    );
    expect(() => parseToolCallOptions({ timeoutMs: 0, throwOnError: false })).toThrow(
      /positive number/,
    );
    for (const bad of [null, 'x', 5, [false]]) {
      expect(() => parseToolCallOptions(bad)).toThrow('tools.call options must be an object');
    }
  });
});
