import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/**
 * An operation of a bucket that is measured; `read` counts as `get`, `exists` as `stat`,
 * `deleteMany` as `delete`, every call of a multipart upload as `multipart`.
 */
export type BucketOperation =
  'connect' | 'put' | 'get' | 'stat' | 'list' | 'copy' | 'delete' | 'sign' | 'ping' | 'multipart';

/**
 * How an operation ended: `not-found` for a `BucketObjectNotFoundError`, `conflict` for a
 * `BucketConflictError`, `error` for any other error.
 */
export type OperationResult = 'ok' | 'not-found' | 'conflict' | 'error';

/**
 * The Prometheus metrics of the buckets, created through `metricFactory` of `@leyyo/core` at their
 * first use. Nothing is measured until the application plugs a metrics package into the core.
 */
export interface BucketMetrics {
  /** Counts an operation by how it ended and records how long it took. */
  measured(connection: string, op: BucketOperation, result: OperationResult, seconds: number): void;
  /** Only for tests: forgets the metrics, so they are created again at their next use. */
  $testReset(): void;
}

class BucketMetricsImpl implements BucketMetrics {
  private _operations: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  /** Creates the metrics through `metricFactory` of `@leyyo/core` at their first use. */
  private _create(): void {
    if (this._operations !== undefined) {
      return;
    }
    this._operations = metricFactory.createCounter({
      name: 'bucket_operations_total',
      help: 'Operations of a bucket, by how they ended',
      labelNames: ['connection', 'op', 'result'],
    });
    this._duration = metricFactory.createHistogram({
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
    this._create();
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
