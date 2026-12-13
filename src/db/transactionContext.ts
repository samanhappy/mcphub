import { AsyncLocalStorage } from 'node:async_hooks';
import type { DataSource, QueryRunner } from 'typeorm';
import { logger } from '../utils/logger.js';

export interface TransactionLifecycle {
  afterCommit: Array<() => void | Promise<void>>;
  aborted: boolean;
}

export const databaseTransaction = new AsyncLocalStorage<QueryRunner>();
const transactionLifecycle = new AsyncLocalStorage<TransactionLifecycle>();

export const isInDatabaseTransaction = (): boolean =>
  Boolean(databaseTransaction.getStore()?.isTransactionActive);

/**
 * Run independent persistence work outside any ambient request transaction
 * so an outer rollback (e.g. a 401 path or caller transaction) never discards it.
 */
export const runOutsideDatabaseTransaction = <T>(fn: () => Promise<T>): Promise<T> =>
  databaseTransaction.exit(() => transactionLifecycle.exit(fn));

// TypeORM creates a savepoint when the request's PostgreSQL transaction is already active.
export const withDatabaseSavepoint = <T>(work: () => Promise<T>): Promise<T> => {
  const runner = databaseTransaction.getStore();
  return runner?.isTransactionActive ? runner.manager.transaction(work) : work();
};

export const createTransactionLifecycle = (): TransactionLifecycle => ({
  afterCommit: [],
  aborted: false,
});

export const runWithTransactionLifecycle = <T>(
  runner: QueryRunner,
  lifecycle: TransactionLifecycle,
  fn: () => T,
): T => databaseTransaction.run(runner, () => transactionLifecycle.run(lifecycle, fn));

export const runInDatabaseTransaction = <T>(
  runner: QueryRunner,
  fn: () => T,
): { result: T; lifecycle: TransactionLifecycle } => {
  const lifecycle = createTransactionLifecycle();
  const result = runWithTransactionLifecycle(runner, lifecycle, fn);
  return { result, lifecycle };
};

export const runAfterTransactionCommit = async (
  hook: () => void | Promise<void>,
): Promise<void> => {
  const lifecycle = transactionLifecycle.getStore();
  if (lifecycle) {
    if (lifecycle.aborted || !isInDatabaseTransaction()) {
      return;
    }
    lifecycle.afterCommit.push(hook);
    return;
  }
  await hook();
};

export const markTransactionAborted = (): void => {
  const lifecycle = transactionLifecycle.getStore();
  if (lifecycle) {
    lifecycle.aborted = true;
  }
};

export const flushAfterCommitHooks = async (
  lifecycle: TransactionLifecycle,
  respond?: () => Promise<void>,
): Promise<void> => {
  await databaseTransaction.exit(() =>
    transactionLifecycle.exit(async () => {
      for (const hook of lifecycle.afterCommit) {
        try {
          await hook();
        } catch (error) {
          logger.error('Post-commit hook failed:', error);
        }
      }
      await respond?.();
    }),
  );
};

// Existing DAOs keep their interfaces; an API mutation uses one transaction across them.
export const scopedDataSource = (source: DataSource): DataSource => {
  const runner = databaseTransaction.getStore();
  if (runner === undefined) return source;
  const lifecycle = transactionLifecycle.getStore();
  if (!runner.isTransactionActive || lifecycle?.aborted) {
    throw new Error('Database transaction is no longer active');
  }
  return new Proxy(source, {
    get(target, property) {
      if (!runner.isTransactionActive || lifecycle?.aborted) {
        throw new Error('Database transaction is no longer active');
      }
      if (property === 'manager') return runner.manager;
      if (
        ['getRepository', 'query', 'transaction', 'createQueryBuilder'].includes(String(property))
      ) {
        const method = Reflect.get(runner.manager, property);
        return method.bind(runner.manager);
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};
