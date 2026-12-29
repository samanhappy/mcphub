import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  inputRequired,
  ProtocolError,
  ProtocolErrorCode,
  type ElicitRequestFormParams,
  type ElicitResult,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { z } from 'zod';
import { RequestContextService } from './requestContextService.js';
import { ROUTE_HEADER_NAME } from './routeServerService.js';

const answerSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('accept'),
    content: z.record(
      z.string(),
      z.union([z.string(), z.boolean(), z.number(), z.array(z.string())]),
    ),
  }),
  z.object({ action: z.literal('decline') }),
  z.object({ action: z.literal('cancel') }),
]);

const FORM_TIMEOUT_MS = 60_000;
const MAX_PENDING = 256;
const MAX_PER_SCOPE = 16;
const pending = new Map<string, StatelessForm>();
const invalid = () =>
  new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid or expired elicitation response');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// One upstream invocation, potentially multiple HTTP rounds. Only the bearer of the
// current random handle can answer. Never use a client-supplied state as a command.
export class StatelessForm {
  private round = deferred<unknown>();
  private question?: {
    id: string;
    answer: ReturnType<typeof deferred<ElicitResult>>;
    params: ElicitRequestFormParams;
    expires: number;
  };
  authorize?: () => Promise<boolean>;
  started = false;

  constructor(
    private readonly scope: string,
    private readonly binding: unknown,
  ) {}

  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;

  // The SDK closes each HTTP transport after its response, including input_required.
  // Propagate disconnects only while that particular round is awaiting its result.
  private wait(signal: AbortSignal) {
    const abort = () => this.lifetime.abort(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    return this.round.promise.finally(() => signal.removeEventListener('abort', abort));
  }

  run(call: () => Promise<unknown>, signal: AbortSignal) {
    const finish = () => {
      this.authorize = undefined;
      if (this.question) this.cancel();
    };
    void call().then(
      (result) => {
        finish();
        this.round.resolve(result);
      },
      (error) => {
        finish();
        this.round.reject(error);
      },
    );
    return this.wait(signal);
  }

  async ask(params: ElicitRequestFormParams, signal: AbortSignal): Promise<ElicitResult> {
    signal.throwIfAborted();
    if (
      this.question ||
      !this.authorize ||
      pending.size >= MAX_PENDING ||
      [...pending.values()].filter((entry) => entry.scope === this.scope).length >= MAX_PER_SCOPE
    ) {
      throw new Error('Elicitation unavailable');
    }
    this.started = true;
    const id = randomUUID();
    const answer = deferred<ElicitResult>();
    const abort = () => {
      pending.delete(id);
      answer.reject(new Error('Elicitation cancelled or expired'));
    };
    const timer = setTimeout(() => this.lifetime.abort(), FORM_TIMEOUT_MS);
    timer.unref();
    signal.addEventListener('abort', abort, { once: true });
    this.question = { id, answer, params, expires: Date.now() + FORM_TIMEOUT_MS };
    pending.set(id, this);
    try {
      this.round.resolve(
        inputRequired({
          requestState: id,
          inputRequests: {
            form: { method: 'elicitation/create', params: { ...params, mode: 'form' } },
          },
        }),
      );
      return await answer.promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      pending.delete(id);
      this.question = undefined;
    }
  }

  async resume(
    id: string,
    binding: unknown,
    signal: AbortSignal,
    responses?: Record<string, unknown>,
  ) {
    const question = this.question;
    const parsed = answerSchema.safeParse(responses?.form);
    if (
      question?.id !== id ||
      !isDeepStrictEqual(binding, this.binding) ||
      !parsed.success ||
      Object.keys(responses ?? {}).length !== 1
    ) {
      throw invalid();
    }
    const result = parsed.data;
    if (result.action === 'accept') {
      const validate = new AjvJsonSchemaValidator().getValidator({
        ...question.params.requestedSchema,
        additionalProperties: false,
      });
      if (!validate(result.content).valid) throw invalid();
    }
    // Recheck under the retry's fresh authorization context. Only one racing reply wins.
    if (
      !(await this.authorize?.()) ||
      signal.aborted ||
      Date.now() >= question.expires ||
      pending.get(id) !== this
    ) {
      throw invalid();
    }
    pending.delete(id);
    this.round = deferred<unknown>();
    question.answer.resolve(result);
    return this.wait(signal);
  }

  cancel() {
    this.lifetime.abort();
  }
}

export function cancelPendingForms() {
  for (const form of pending.values()) form.cancel();
  pending.clear();
}

export function withStatelessForm(
  params: { name: string; arguments?: unknown; _meta?: Record<string, unknown> },
  req: ServerContext['mcpReq'] | undefined,
  withServerScope: <T>(action: () => Promise<T>) => Promise<T>,
  call: (form?: StatelessForm) => Promise<unknown>,
) {
  if (!req) return call();
  const service = RequestContextService.getInstance();
  const context = service.getRequestContext();
  if (!context?.stateless) return call();
  const id = req.requestState();
  const scope = context.clientStateScope;
  const capabilities = context.clientCapabilities as
    | { elicitation?: { form?: object } }
    | undefined;
  const mode = capabilities?.elicitation?.form;
  const enabled =
    mode && typeof mode === 'object' && !Array.isArray(mode) && !context.requestScopedGrants;
  const binding = () =>
    structuredClone([
      scope,
      service.getHeader('x-mcphub-state-id'),
      service.getHeader(ROUTE_HEADER_NAME),
      params._meta?.['openai/session'],
      params.name,
      params.arguments ?? {},
    ]);
  if (
    id !== undefined ||
    req.inputResponses !== undefined ||
    req.droppedInputResponseKeys?.length
  ) {
    const form = typeof id === 'string' && pending.get(id);
    if (!enabled || !scope || !form || req.droppedInputResponseKeys?.length) throw invalid();
    return withServerScope(() => form.resume(id, binding(), req.signal, req.inputResponses));
  }
  if (!enabled || !scope) return call();
  const form = new StatelessForm(scope, binding());
  return form.run(() => call(form), req.signal);
}
