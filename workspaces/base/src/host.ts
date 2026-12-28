import {
  connections,
  Injectable,
  type Connection,
  type ConnectionSpec,
  logger,
  healthChecks,
  OnBootstrap,
  OnReady,
  OnShutdown,
  OnVerify,
  timeLimits,
  type HookCall,
} from '@leyyo/core';
import type { BucketBase } from './base.ts';
import { BucketUnavailableError } from './bucket-unavailable.error.ts';
import { buckets } from './pool.ts';
import { FQN } from './leyyo/namespace.ts';

// The pool with the methods the package uses itself.
const log = logger.named(FQN.of('BucketHost'));
/** The watch of the pool (`@leyyo/core`): tells of a late attach and keeps the work it began. */
const watch = buckets.$leyyo.watch;
const DEFAULT_SHUTDOWN_MS = 10_000;

/**
 * Puts the buckets into the lifecycle: an eager connection (or one with `shouldCreate`) opens at
 * bootstrap, any other on its first call; all close at shutdown.
 * Every connection gets a non-critical health check, `bucket-<name>`, in `healthChecks` of
 * `@leyyo/core`, and `bucketMetrics` measures the operations; they run once the application has
 * plugged a health and metrics package into the core. A connection attached after `connect` ran
 * (inside a bootstrap hook that runs after it, or while the application runs) joins the same way
 * as it is attached. Joins the application when the package is imported; never call it yourself.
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
    // From here on a connection joins as it is attached (record-39).
    watch.begin();
    watch.watch(this._startLate);
    // Read and checked at start, also for a connection that opens later.
    list.forEach((b) => b.$leyyo.options());
    const specs = list.map((b) => this._specOf(b));
    specs.forEach((s) => connections.register(s));
    await connections.startAll(specs);
    this._registerChecks();
  }

  /**
   * Waits for the connections attached after `connect` (inside a bootstrap or a ready hook): the
   * config of each was read as it was attached, and an eager one (or one with `shouldCreate`)
   * opens then. A wrong config or an eager required connection that cannot open stops the start
   * here, as in `connect`. Runs at `ready` and again at `verify`, after every ready hook; one
   * attached later still opens on its first call (an eager one at once, its failure logged as an
   * error).
   * @throws {ConfigLoadError} and the errors of an eager connection's open.
   */
  @OnReady()
  @OnVerify()
  async connectLate(call?: HookCall): Promise<void> {
    // The start ends at `verify` (and on a direct call): a late one logs its failure from then on.
    await watch.settle(call?.stage !== 'ready');
  }

  /**
   * Brings a connection attached after `connect` into the lifecycle: known to `connections` at
   * once, so its first call opens it; its config read and an eager one opened in the background,
   * waited for by `connectLate` during the start and logged as an error after it. A field, so the
   * same function is watched once however often `connect` runs.
   */
  private readonly _startLate = (bucket: BucketBase): void => {
    const spec = this._specOf(bucket, false);
    connections.register(spec);
    this._registerChecks([bucket]);
    const starting = Promise.resolve().then(() => {
      bucket.$leyyo.options();
      return connections.start(this._specOf(bucket));
    });
    watch.late(starting, (e) => {
      log.error('a bucket attached after the start failed', e, {
        bucket: bucket.name,
        driver: bucket.tech,
      });
    });
  };

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning with the bucket's name.
   * One that does not close within half the hook's time (5 s when called outside the lifecycle) is
   * named in a warning with its area and connection; the others go on.
   */
  @OnShutdown()
  async close(call?: HookCall): Promise<void> {
    watch.unwatch();
    connections.stop('bucket');
    // Half the hook's time per connection: a hung one is named here before the lifecycle gives up.
    const timeoutMs = Math.max(1, Math.floor((call?.timeoutMs ?? DEFAULT_SHUTDOWN_MS) / 2));
    // A close builds nothing: a setup left without .attach() was never started.
    await Promise.all(
      buckets.$leyyo.attached().map(async (connection) => {
        // A failed close may lose data (a store that writes on close); it is never silent.
        const disconnecting = Promise.resolve()
          .then(() => connection.close())
          .catch((e: unknown) => {
            log.warn('a bucket failed to close', e, { bucket: connection.name });
          });
        if (await timeLimits.outlasts(disconnecting, timeoutMs)) {
          log.warn('a bucket did not close in time', {
            area: 'bucket',
            connection: connection.name,
            timeoutMs,
          });
        }
      }),
    );
  }

  /** How `connections` opens a bucket connection, and when (its direction, whether it is eager). */
  private _specOf(bucket: BucketBase, isEager = bucket.$leyyo.isEager()): ConnectionSpec {
    return {
      area: 'bucket',
      name: bucket.name,
      open: (signal?: AbortSignal) => bucket.connect(signal),
      probe: () => connections.probe(bucket),
      unavailable: () =>
        new BucketUnavailableError({ connection: bucket.name, driver: bucket.tech, op: 'down' }),
      direction: bucket.direction,
      isEager,
    };
  }

  /** A non-critical check per connection, registered once per process. */
  private _registerChecks(list: readonly BucketBase[] = buckets.list()): void {
    for (const connection of list) {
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
