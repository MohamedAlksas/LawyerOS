import { PrismaPg } from '@prisma/adapter-pg';

type PrismaPgArgs = ConstructorParameters<typeof PrismaPg>;
type PrismaPgAdapterInstance = Awaited<ReturnType<PrismaPg['connect']>>;
type PrismaPgTransaction = Awaited<ReturnType<PrismaPgAdapterInstance['startTransaction']>>;

/**
 * Serializes all queries and lifecycle calls on a pinned `pg.PoolClient` inside a
 * Prisma interactive transaction.
 *
 * `@prisma/adapter-pg` shares one pinned `pg.PoolClient` per `PgTransaction` and can
 * dispatch concurrent `performIO` calls when Prisma executes parallel operations inside
 * `prisma.$transaction`, which triggers `pg@9.0` deprecation warnings and risks protocol
 * errors in `pg@9`. Returning a fresh wrapper object (rather than mutating `tx` in place)
 * also ensures savepoint helpers that delegate to `this.executeRaw` never deadlock.
 */
export function serializePgTransaction(tx: PrismaPgTransaction): PrismaPgTransaction {
  let queue: Promise<void> = Promise.resolve();
  const enqueue = <T>(op: () => Promise<T>): Promise<T> => {
    const result = queue.then(op, op);
    queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };

  const wrapped: PrismaPgTransaction = {
    provider: tx.provider,
    adapterName: tx.adapterName,
    options: tx.options,
    queryRaw: (query) => enqueue(() => tx.queryRaw(query)),
    executeRaw: (query) => enqueue(() => tx.executeRaw(query)),
    commit: () => enqueue(() => tx.commit()),
    rollback: () => enqueue(() => tx.rollback()),
  };

  if (tx.createSavepoint) {
    const fn = tx.createSavepoint.bind(tx);
    wrapped.createSavepoint = (name) => enqueue(() => fn(name));
  }
  if (tx.rollbackToSavepoint) {
    const fn = tx.rollbackToSavepoint.bind(tx);
    wrapped.rollbackToSavepoint = (name) => enqueue(() => fn(name));
  }
  if (tx.releaseSavepoint) {
    const fn = tx.releaseSavepoint.bind(tx);
    wrapped.releaseSavepoint = (name) => enqueue(() => fn(name));
  }

  return wrapped;
}

function wrapAdapter(adapter: PrismaPgAdapterInstance): PrismaPgAdapterInstance {
  const originalStartTransaction = adapter.startTransaction.bind(adapter);
  adapter.startTransaction = async (isolationLevel) => {
    const tx = await originalStartTransaction(isolationLevel);
    return serializePgTransaction(tx);
  };
  return adapter;
}

/**
 * Creates a `PrismaPg` driver adapter whose `startTransaction` wraps each
 * `PgTransaction` with `serializePgTransaction`.
 */
export function createPrismaPgAdapter(
  poolOrConfig: PrismaPgArgs[0],
  options?: PrismaPgArgs[1]
): PrismaPg {
  const adapterFactory = new PrismaPg(poolOrConfig, options);
  const originalConnect = adapterFactory.connect.bind(adapterFactory);
  const originalConnectToShadowDb = adapterFactory.connectToShadowDb.bind(adapterFactory);

  adapterFactory.connect = async () => wrapAdapter(await originalConnect());
  adapterFactory.connectToShadowDb = async () => wrapAdapter(await originalConnectToShadowDb());

  return adapterFactory;
}
