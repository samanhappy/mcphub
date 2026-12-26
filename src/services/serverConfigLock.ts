import { validateServerName } from '../utils/serverNameValidation.js';
import { withKeyedLock } from './replicaLock.js';

const lockKey = (serverName: string) => JSON.stringify(['server-config', serverName]);

/**
 * Serialize the configuration updates of one server in this process. A rename
 * also takes the lock of the target name, since it can publish that name
 * before its configuration write finishes; both locks are taken in name order.
 *
 * The lock is reentrant: a caller that reads a server's stored record, merges a
 * partial change into it and submits the result through `updateServer` must
 * hold it around the whole sequence, or a concurrent update can land between
 * the read and the write and be overwritten by the stale snapshot.
 */
export const withServerConfigLock = <T>(
  name: string,
  newName: unknown,
  action: () => Promise<T>,
): Promise<T> => {
  const target = validateServerName(newName).normalized;
  if (!target || target === name) return withKeyedLock(lockKey(name), action);
  const [first, second] = [name, target].sort();
  return withKeyedLock(lockKey(first), () => withKeyedLock(lockKey(second), action));
};
