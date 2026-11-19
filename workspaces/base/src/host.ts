import {
  connections,
  Injectable,
  type Connection,
  logger,
  healthChecks,
  OnBootstrap,
  OnShutdown,
} from '@leyyo/core';
import { BucketUnavailableError } from './bucket-unavailable.error.ts';
import { buckets, type BucketPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const bucketPool = buckets as BucketPoolImpl;
const log = logger.named('leyyo.bucket.BucketHost');

/**
 * Puts the buckets into the lifecycle: they open at bootstrap and close at shutdown.
 * Every connection gets a non-critical health check, `bucket-<name>`, in `healthChecks` of
 * `@leyyo/core`, and `bucketMetrics` measures the operations; they run once the application has
 * plugged a health and metrics package into the core. Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class BucketHost {
  /**
   * Attaches the setups left without `.attach()`, then opens every connection; a required one that
   * fails stops the start, an optional one (`.optional()`) is tried again in the background.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    bucketPool.verify();
    await Promise.all(
      bucketPool.list().map((b) =>
        connections.open({
          area: 'bucket',
          name: b.name,
          open: () => b.connect(),
          probe: () => (b.isConnected ? b.ping() : b.connect()),
          unavailable: () => new BucketUnavailableError({ bucket: b.name, op: 'down' }),
        }),
      ),
    );
    this._registerChecks();
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning with the bucket's name.
   */
  @OnShutdown()
  async close(): Promise<void> {
    connections.stop('bucket');
    const list = bucketPool.list();
    const results = await Promise.allSettled(list.map((b) => b.close()));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        log.warn('a bucket failed to close', r.reason, { bucket: list[index]?.name });
      }
    });
  }

  /** A non-critical check per connection, registered once per process. */
  private _registerChecks(): void {
    for (const connection of bucketPool.list()) {
      const name = `bucket-${connection.name}`;
      if (!healthChecks.has(name)) {
        healthChecks.register({
          name,
          critical: false,
          ...this._connectionOf(connection.name),
          check: () => connection.ping(),
        });
      }
    }
  }

  /** The state of a connection for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('bucket', name);
    return connection === undefined ? {} : { connection };
  }
}
