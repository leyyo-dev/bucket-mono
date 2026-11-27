import {
  connections,
  Injectable,
  type Connection,
  type ConnectionSpec,
  logger,
  healthChecks,
  OnBootstrap,
  OnShutdown,
} from '@leyyo/core';
import type { BucketBase } from './base.ts';
import { BucketUnavailableError } from './bucket-unavailable.error.ts';
import { buckets } from './pool.ts';

// The pool with the methods the package uses itself.
const log = logger.named('leyyo.bucket.BucketHost');

/**
 * Puts the buckets into the lifecycle: an eager connection (or one with `shouldCreate`) opens at
 * bootstrap, any other on its first call; all close at shutdown.
 * Every connection gets a non-critical health check, `bucket-<name>`, in `healthChecks` of
 * `@leyyo/core`, and `bucketMetrics` measures the operations; they run once the application has
 * plugged a health and metrics package into the core. Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class BucketHost {
  /**
   * Attaches the setups left without `.attach()` and reads the config of every connection (a wrong
   * config stops the start, opened or not), then opens the eager connections
   * (`.configure({ eager: true })`, `BUCKET_<DRIVER>_EAGER`, `BUCKET_EAGER`, the memory bucket) and
   * those with `shouldCreate`; a required one that fails stops the start, an optional one
   * (`.optional()`) is tried again in the background. Any other connection opens on its first call
   * (its driver loads its library then), and its health check is `UP` (idle) until then.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    buckets.$leyyo.verify();
    const list = buckets.list();
    // Read and checked at start, also for a connection that opens later.
    list.forEach((b) => b.$leyyo.options());
    const specs = list.map((b) => this._specOf(b));
    specs.forEach((s) => connections.register(s));
    await Promise.all(specs.map((s) => connections.start(s)));
    this._registerChecks();
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning with the bucket's name.
   */
  @OnShutdown()
  async close(): Promise<void> {
    connections.stop('bucket');
    const list = buckets.list();
    const results = await Promise.allSettled(list.map((b) => b.close()));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        log.warn('a bucket failed to close', r.reason, { bucket: list[index]?.name });
      }
    });
  }

  /** How `connections` opens a bucket connection, and when (its direction, whether it is eager). */
  private _specOf(bucket: BucketBase): ConnectionSpec {
    return {
      area: 'bucket',
      name: bucket.name,
      open: () => bucket.connect(),
      probe: () => connections.probe(bucket),
      unavailable: () => new BucketUnavailableError({ bucket: bucket.name, op: 'down' }),
      direction: bucket.direction,
      isEager: bucket.$leyyo.isEager(),
    };
  }

  /** A non-critical check per connection, registered once per process. */
  private _registerChecks(): void {
    for (const connection of buckets.list()) {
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

  /** The state of a connection for its health check, once it was registered. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('bucket', name);
    return connection === undefined ? {} : { connection };
  }
}
