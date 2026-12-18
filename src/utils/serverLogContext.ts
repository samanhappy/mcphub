import { AsyncLocalStorage } from 'node:async_hooks';

interface LogContext {
  serverName?: string;
  toolName?: string;
}

/**
 * The upstream server, and during a tool call the tool, the current work
 * belongs to. The log service stamps them on every entry written while they
 * are set (`serverName`, `toolName`), so a line is attributed even when the
 * helper that writes it never sees the names.
 *
 * The context follows async continuations, which also means work queued by a
 * shared scheduler runs in the context of whatever happened to drain the
 * queue. Such schedulers set the context per job, and a callback that waits
 * in someone else's queue (the startup connect gate) is bound to its server
 * before it is queued.
 */
const serverLogContext = new AsyncLocalStorage<LogContext>();

/**
 * Runs `fn` attributed to `serverName`; `undefined` clears an inherited server.
 * An inherited tool is cleared unless `toolName` is passed, so a connection
 * opened during a call does not carry that call's tool for the rest of its life.
 */
export const withServerLogContext = <T>(
  serverName: string | undefined,
  fn: () => T,
  toolName?: string,
): T => serverLogContext.run({ serverName, toolName }, fn);

/** Returns `fn` bound to `serverName`, whatever context it is later called from. */
export const bindServerLogContext = <A extends unknown[], R>(
  serverName: string,
  fn: (...args: A) => R,
): ((...args: A) => R) => serverLogContext.run({ serverName }, () => AsyncLocalStorage.bind(fn));

/**
 * Runs one tool call in a context of its own. The server and tool are only
 * known once the call is resolved, so `attributeToolCallLogs` fills them in.
 */
export const withToolCallLogContext = <T>(fn: () => T): T => serverLogContext.run({}, fn);

/** Attributes the rest of the current tool call, including its error handling. */
export const attributeToolCallLogs = (serverName: string, toolName: string): void => {
  const context = serverLogContext.getStore();
  if (context) Object.assign(context, { serverName, toolName });
};

export const getServerLogContext = (): string | undefined =>
  serverLogContext.getStore()?.serverName;

export const getToolLogContext = (): string | undefined => serverLogContext.getStore()?.toolName;

// Tool names of the calls in flight, per upstream connection.
const runningTools = new WeakMap<object, string[]>();

/** Marks `toolName` as running on `connection` until the returned function is called. */
export const trackRunningTool = (connection: object, toolName: string): (() => void) => {
  const running = runningTools.get(connection) ?? [];
  runningTools.set(connection, running);
  running.push(toolName);
  return () => {
    running.splice(running.indexOf(toolName), 1);
  };
};

/**
 * The tool running on `connection`, for output that does not say which call it
 * belongs to (`stdio` stderr). `undefined` when none or several different ones
 * are running, rather than a guess.
 */
export const getRunningTool = (connection: object): string | undefined => {
  const [first, ...rest] = runningTools.get(connection) ?? [];
  return rest.every((toolName) => toolName === first) ? first : undefined;
};
