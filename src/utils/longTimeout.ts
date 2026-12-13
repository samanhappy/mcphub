/** Node's largest timer delay; a longer delay fires after 1 ms instead. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Runs `callback` after `delayMs`, even beyond MAX_TIMEOUT_MS, by chaining timers.
 * `onTimer` receives each timer as it is armed; clearing the latest one cancels the wait.
 */
export const setLongTimeout = (
  callback: () => void,
  delayMs: number,
  onTimer: (timer: NodeJS.Timeout) => void,
): void => {
  onTimer(
    setTimeout(
      () => {
        if (delayMs > MAX_TIMEOUT_MS) {
          setLongTimeout(callback, delayMs - MAX_TIMEOUT_MS, onTimer);
        } else {
          callback();
        }
      },
      Math.min(delayMs, MAX_TIMEOUT_MS),
    ),
  );
};
