import { testResets } from '@leyyo/core';

/** A counter of `@leyyo/app-infra`, as far as the bucket base uses it. */
interface MetricCounter {
  inc(labels: Readonly<Record<string, string>>, value?: number): void;
}

/** A histogram of `@leyyo/app-infra`, as far as the bucket base uses it. */
interface MetricHistogram {
  observe(labels: Readonly<Record<string, string>>, value: number): void;
}

/** The part of `metrics` of `@leyyo/app-infra` the bucket base needs. */
export interface MetricFactory {
  createCounter(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricCounter;
  createHistogram(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricHistogram;
}

/**
 * An operation of a bucket that is measured; `read` counts as `get`, `exists` as `stat`,
 * `deleteMany` as `delete`.
 */
export type BucketOperation =
  'connect' | 'put' | 'get' | 'stat' | 'list' | 'copy' | 'delete' | 'sign' | 'ping';

/**
 * How an operation ended: `not-found` for a `BucketObjectNotFoundError`, `conflict` for a
 * `BucketConflictError`, `error` for any other error.
 */
export type OperationResult = 'ok' | 'not-found' | 'conflict' | 'error';

/**
 * The Prometheus metrics of the buckets. Nothing is measured until the host attaches them, which
 * it does only when the application has imported `@leyyo/app-infra`.
 */
export interface BucketMetrics {
  /** Creates the metrics once; later calls do nothing. */
  attach(factory: MetricFactory): void;
  /** Counts an operation by how it ended and records how long it took. */
  measured(connection: string, op: BucketOperation, result: OperationResult, seconds: number): void;
  /** Only for tests: forgets the metrics, so another factory can be attached. */
  $testReset(): void;
}

class BucketMetricsImpl implements BucketMetrics {
  private _operations: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  attach(factory: MetricFactory): void {
    if (this._operations !== undefined) {
      return;
    }
    this._operations = factory.createCounter({
      name: 'bucket_operations_total',
      help: 'Operations of a bucket, by how they ended',
      labelNames: ['connection', 'op', 'result'],
    });
    this._duration = factory.createHistogram({
      name: 'bucket_operation_duration_seconds',
      help: 'How long an operation of a bucket took',
      labelNames: ['connection', 'op'],
    });
  }

  measured(
    connection: string,
    op: BucketOperation,
    result: OperationResult,
    seconds: number,
  ): void {
    this._operations?.inc({ connection, op, result });
    this._duration?.observe({ connection, op }, seconds);
  }

  $testReset(): void {
    this._operations = undefined;
    this._duration = undefined;
  }
}

/** The metrics of the buckets of the process. */
export const bucketMetrics: BucketMetrics = new BucketMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.bucket.metrics', () => {
  bucketMetrics.$testReset();
});
