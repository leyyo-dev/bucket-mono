import { afterAll, describe, expect, it } from 'vitest';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketObjectNotFoundError,
  BucketRangeError,
  buckets,
  BucketStorageError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import { GcsBucket } from '@leyyo/bucket-gcs';

afterAll(() => {
  buckets.$testReset();
});

/** An error as the library throws it: `ApiError` with the HTTP status in `code`. */
function apiError(status: number): Error {
  return Object.assign(new Error(`status ${String(status)}`), { code: status });
}

describe('[2.1] setup', () => {
  it('[2.1.1] requestTimeoutMs of .bucket() wins over the timeout of .gcs()', () => {
    const bucket = GcsBucket.create('timeout')
      .bucket({ name: 'x', requestTimeoutMs: 1500 })
      .gcs({ projectId: 'p', timeout: 9000 })
      .attach();
    const options = (bucket as unknown as { _options: Record<string, unknown> })._options;
    expect(options).toMatchObject({ projectId: 'p', timeout: 1500 });
  });
});

describe('[2.2] errors', () => {
  it('[2.2.1] maps the errors of the library by status, then by socket code', () => {
    const bucket = GcsBucket.create('errors').bucket({ name: 'x' }).attach();
    const cases: [unknown, unknown][] = [
      [apiError(404), BucketObjectNotFoundError],
      [apiError(412), BucketConflictError],
      [apiError(409), BucketConflictError],
      [apiError(416), BucketRangeError],
      [apiError(401), BucketAuthenticationError],
      [apiError(403), BucketAuthenticationError],
      [apiError(429), BucketUnavailableError],
      [apiError(503), BucketUnavailableError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
      [apiError(400), BucketStorageError],
      [new Error('weird'), BucketStorageError],
    ];
    for (const [error, cls] of cases) {
      expect(bucket.mapError(error, 'get')).toBeInstanceOf(cls);
    }
  });
});

// A local run (fake-gcs-server): GCS_URL=http://localhost:54443/leyyo-test
// Links need a service account key, so they run only with GOOGLE_APPLICATION_CREDENTIALS.
const url = process.env['GCS_URL'];
describe.skipIf(url === undefined)('[3] suite', () => {
  const parsed = new URL(url ?? 'http://localhost');
  const isEmulator = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  bucketSuite(3, {
    attach: (name, prefix) =>
      GcsBucket.create(name)
        .bucket({ name: parsed.pathname.slice(1), prefix, shouldCreate: true })
        .gcs({
          projectId: process.env['GCS_PROJECT'] ?? 'leyyo-test',
          ...(isEmulator ? { apiEndpoint: `${parsed.protocol}//${parsed.host}` } : {}),
        })
        .attach(),
    ...(process.env['GOOGLE_APPLICATION_CREDENTIALS'] === undefined ? {} : { fetchLink: fetch }),
  });
});
