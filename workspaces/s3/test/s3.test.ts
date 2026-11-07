import { afterAll, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketRangeError,
  buckets,
  BucketStorageError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import { S3Bucket, S3VendorItems, type S3Vendor } from '@leyyo/bucket-s3';

afterAll(() => {
  buckets.$testReset();
});

/** The key of a developer error, or `undefined` for anything else. */
function codeOf(call: () => unknown): string | undefined {
  try {
    call();
  } catch (e) {
    return e instanceof DeveloperError ? e.code : undefined;
  }
  return undefined;
}

/** An error as the SDK throws it: a name and the HTTP status. */
function sdkError(name: string, status?: number): Error {
  return Object.assign(new Error(name), {
    name,
    ...(status === undefined ? {} : { $metadata: { httpStatusCode: status } }),
  });
}

const ENDPOINT = { endpoint: 'http://localhost:9000', region: 'us-east-1' };

describe('[2.1] setup', () => {
  it('[2.1.1] .s3() is required, and a vendor other than aws needs an endpoint', () => {
    expect(codeOf(() => S3Bucket.create('a').bucket({ name: 'x' }).attach())).toBe(
      'leyyo.bucket.missing-options',
    );
    expect(
      codeOf(() => S3Bucket.create('b').bucket({ name: 'x' }).s3({}).vendor('r2').attach()),
    ).toBe('leyyo.bucket.invalid-options');
    expect(codeOf(() => S3Bucket.create('c').vendor('nope' as S3Vendor))).toBe(
      'leyyo.bucket.invalid-options',
    );
  });

  it('[2.1.2] every vendor has a preset, and .s3() wins over it', () => {
    for (const vendor of S3VendorItems) {
      const bucket = S3Bucket.create(`v-${vendor}`)
        .bucket({ name: 'x' })
        .s3({ ...ENDPOINT, forcePathStyle: false })
        .vendor(vendor)
        .attach();
      expect(bucket.vendor).toBe(vendor);
      const config = (bucket as unknown as { _config: Record<string, unknown> })._config;
      expect(config['forcePathStyle']).toBe(false);
      expect(config['region']).toBe('us-east-1');
    }
    const garage = S3Bucket.create('garage')
      .bucket({ name: 'x' })
      .s3({ endpoint: 'http://localhost:3900' })
      .vendor('garage')
      .attach();
    expect((garage as unknown as { _config: Record<string, unknown> })._config).toMatchObject({
      forcePathStyle: true,
      region: 'garage',
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  });
});

describe('[2.2] errors', () => {
  it('[2.2.1] maps the errors of the SDK by name, then by status, then by socket code', () => {
    const bucket = S3Bucket.create('errors').bucket({ name: 'x' }).s3(ENDPOINT).attach();
    const cases: [unknown, unknown][] = [
      [sdkError('NoSuchKey', 404), BucketObjectNotFoundError],
      [sdkError('NoSuchBucket', 404), BucketNotFoundError],
      [sdkError('PreconditionFailed', 412), BucketConflictError],
      [sdkError('InvalidRange', 416), BucketRangeError],
      [sdkError('SignatureDoesNotMatch', 403), BucketAuthenticationError],
      [sdkError('SlowDown', 503), BucketUnavailableError],
      [sdkError('Unknown', 403), BucketAuthenticationError],
      [sdkError('Unknown', 500), BucketUnavailableError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
      [sdkError('Weird'), BucketStorageError],
    ];
    for (const [error, cls] of cases) {
      expect(bucket.mapError(error, 'get')).toBeInstanceOf(cls);
    }
  });
});

// A local run: S3_URL=http://leyyo:leyyo-secret-123@localhost:59000/leyyo-test S3_VENDOR=minio
const url = process.env['S3_URL'];
describe.skipIf(url === undefined)('[3] suite', () => {
  const parsed = new URL(url ?? 'http://localhost');
  const config = {
    endpoint: `${parsed.protocol}//${parsed.host}`,
    region: process.env['S3_REGION'] ?? 'us-east-1',
    credentials: {
      accessKeyId: decodeURIComponent(parsed.username),
      secretAccessKey: decodeURIComponent(parsed.password),
    },
  };
  bucketSuite(3, {
    attach: (name, prefix) =>
      S3Bucket.create(name)
        .bucket({ name: parsed.pathname.slice(1), prefix, shouldCreate: true })
        .s3(config)
        .vendor((process.env['S3_VENDOR'] ?? 'minio') as S3Vendor)
        .attach(),
    fetchLink: fetch,
  });
});
