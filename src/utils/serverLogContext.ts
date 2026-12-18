import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The upstream server the current work belongs to. The log service stamps it
 * on every entry written while it is set (`serverName`), so a line is
 * attributed to its server even when the helper that writes it never sees
 * the name.
 *
 * The context follows async continuations, which also means work queued by a
 * shared scheduler runs in the context of whatever happened to drain the
 * queue. Such schedulers set the context per job, and a callback that waits
 * in someone else's queue (the startup connect gate) is bound to its server
 * before it is queued.
 */
const serverLogContext = new AsyncLocalStorage<string | undefined>();

/** Runs `fn` attributed to `serverName`; `undefined` clears an inherited server. */
export const withServerLogContext = <T>(serverName: string | undefined, fn: () => T): T =>
  serverLogContext.run(serverName, fn);

/** Returns `fn` bound to `serverName`, whatever context it is later called from. */
export const bindServerLogContext = <A extends unknown[], R>(
  serverName: string,
  fn: (...args: A) => R,
): ((...args: A) => R) => serverLogContext.run(serverName, () => AsyncLocalStorage.bind(fn));

export const getServerLogContext = (): string | undefined => serverLogContext.getStore();
