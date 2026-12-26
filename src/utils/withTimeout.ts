import { setLongTimeout } from './longTimeout.js';

/**
 * Resolve a promise if it settles within the timeout, otherwise reject with a
 * timeout error. The underlying promise is never cancelled; its eventual
 * settlement is observed but ignored once the timeout has fired, so no
 * unhandled rejection is produced.
 *
 * A zero, negative or non-numeric timeout (e.g. a mistyped env value parsed to
 * NaN) means no timeout. A timeout longer than Node's timer limit is honoured
 * by chaining timers instead of firing after 1 ms.
 */
export const withTimeout = <T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> => {
  if (!(timeoutMs > 0)) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    setLongTimeout(
      () => {
        reject(new Error(message));
      },
      timeoutMs,
      (next) => {
        timer = next;
      },
    );

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
};

export default withTimeout;
