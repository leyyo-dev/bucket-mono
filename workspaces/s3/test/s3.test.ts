import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketQuotaError,
  BucketRangeError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import { BUCKET_S3_CONFIG, BucketS3, BucketS3Config, type BucketS3Options } from '@leyyo/bucket-s3';

afterAll(() => {
  buckets.$testReset();
});

/** The client config a bucket builds when it opens. */
function clientConfigOf(bucket: BucketS3): Record<string, unknown> {
  return (bucket as unknown as { _configOf(): Record<string, unknown> })._configOf();
}

/** An error as the SDK throws it: a name and the HTTP status. */
function sdkError(name: string, status?: number): Error {
  return Object.assign(new Error(name), {
    name,
    ...(status === undefined ? {} : { $metadata: { httpStatusCode: status } }),
  });
}

const OPTIONS: BucketS3Options = {
  name: 'x',
  endpoint: 'http://localhost:9000',
  region: 'us-east-1',
};

describe('[2.1] setup', () => {
  it('[2.1.1] .configure() is required, and the generic driver needs an endpoint', async () => {
    expect(testTool.codeOf(() => BucketS3.create('a').attach())).toBe(
      'leyyo.bucket.missing-options',
    );
    const bucket = BucketS3.create('b').configure({ name: 'x' }).attach();
    const error = await testTool.rejectionOf(bucket.connect());
    expect(error instanceof DeveloperError ? error.code : undefined).toBe(
      'leyyo.bucket.invalid-options',
    );
  });

  it('[2.1.2] the preset, .native() over it and the options over both', () => {
    const bucket = BucketS3.create('preset')
      .configure({ ...OPTIONS, region: 'eu-1', accessKeyId: 'id', secretAccessKey: 'secret' })
      .native({ maxAttempts: 2 })
      .attach();
    expect(bucket.tech).toBe('s3');
    expect(clientConfigOf(bucket)).toMatchObject({
      endpoint: 'http://localhost:9000',
      region: 'eu-1',
      maxAttempts: 2,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
    });
  });
});

describe('[2.2] errors', () => {
  it('[2.2.1] maps the errors of the SDK by name, then by status, then by socket code', () => {
    const bucket = BucketS3.create('errors').configure(OPTIONS).attach();
    const cases: [unknown, unknown][] = [
      [sdkError('NoSuchKey', 404), BucketObjectNotFoundError],
      [sdkError('NoSuchBucket', 404), BucketNotFoundError],
      [sdkError('PreconditionFailed', 412), BucketConflictError],
      [sdkError('InvalidRange', 416), BucketRangeError],
      [sdkError('SignatureDoesNotMatch', 403), BucketAuthenticationError],
      [sdkError('SlowDown', 503), BucketQuotaError],
      [sdkError('SlowDownWrite', 503), BucketQuotaError],
      [sdkError('ThrottlingException', 400), BucketQuotaError],
      [sdkError('Unknown', 429), BucketQuotaError],
      [sdkError('RequestTimeout', 400), BucketTimeoutError],
      [sdkError('Unknown', 403), BucketAuthenticationError],
      [sdkError('Unknown', 500), BucketUnavailableError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
      [Object.assign(new Error('dns'), { code: 'EAI_AGAIN' }), BucketUnavailableError],
      [sdkError('Weird'), BucketStorageError],
    ];
    for (const [error, cls] of cases) {
      expect(bucket.mapError(error, 'get')).toBeInstanceOf(cls);
    }
  });
});

// The suite runs when BUCKET_S3_ENDPOINT is set, with _NAME, _REGION, _ACCESS_KEY_ID,
// _SECRET_ACCESS_KEY and _FORCE_PATH_STYLE (locally MinIO, my-minio); skipped otherwise. The
// generic driver checks the target before a put with canOverwrite: false.
const env = testTool.envOf('BUCKET_S3');
const endpoint = env['endpoint'];
describe.skipIf(endpoint === undefined)('[3] suite', () => {
  bucketSuite(3, {
    attach: (name, prefix) =>
      BucketS3.create(name)
        .configure({
          name: env['name'] ?? 'leyyo-test',
          prefix,
          shouldCreate: true,
          endpoint,
          region: env['region'],
          accessKeyId: env['accessKeyId'],
          secretAccessKey: env['secretAccessKey'],
          forcePathStyle: env['forcePathStyle'] !== 'false',
        })
        .attach(),
    fetchLink: fetch,
  });
});

describe('[4.1] config', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[4.1.1] the main bucket reads BUCKET_S3_*, another name its own keys', () => {
    vi.stubEnv('BUCKET_S3_NAME', 'files');
    vi.stubEnv('BUCKET_S3_ENDPOINT', 'http://s3:9000');
    vi.stubEnv('BUCKET_S3_FORCE_PATH_STYLE', 'true');
    vi.stubEnv('BUCKET_S3_AVATARS_NAME', 'avatars');
    vi.stubEnv('BUCKET_S3_AVATARS_ENDPOINT', 'http://other:9000');
    vi.stubEnv('BUCKET_S3_AVATARS_SECRET_ACCESS_KEY', 'secret');
    vi.stubEnv('BUCKET_S3_AVATARS_PREFIX', 'tenants/acme');
    const main = BucketS3.create().configure(BUCKET_S3_CONFIG).attach();
    const avatars = BucketS3.create('avatars').configure(BUCKET_S3_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(main.$leyyo.options()).toMatchObject({
      name: 'files',
      endpoint: 'http://s3:9000',
      forcePathStyle: true,
    });
    expect(avatars.$leyyo.options()).toMatchObject({
      name: 'avatars',
      endpoint: 'http://other:9000',
      secretAccessKey: 'secret',
    });
    expect(avatars.prefix).toBe('tenants/acme');
  });
});

describe.skipIf(endpoint === undefined)('[4.2] links on the server', () => {
  // Read while collecting: the config tests stub and clear the keys.
  const server: BucketS3Options = {
    name: env['name'] ?? 'leyyo-test',
    prefix: `leyyo-links/${String(process.pid)}-${String(Date.now())}`,
    shouldCreate: true,
    endpoint,
    region: env['region'],
    accessKeyId: env['accessKeyId'],
    secretAccessKey: env['secretAccessKey'],
    forcePathStyle: env['forcePathStyle'] !== 'false',
  };

  it('[4.2.1] a put link binds the media type; a get link answers as an attachment', async () => {
    const bucket = BucketS3.create('links').configure(server).attach();
    await bucket.connect();
    try {
      const put = await bucket.signUrl('page.html', { method: 'put' });
      const body = new TextEncoder().encode('<script>alert(1)</script>');
      const html = await fetch(put, {
        method: 'PUT',
        body,
        headers: { 'content-type': 'text/html' },
      });
      expect(html.status).toBe(403);
      const bytes = await fetch(put, {
        method: 'PUT',
        body,
        headers: { 'content-type': 'application/octet-stream' },
      });
      expect(bytes.status).toBeLessThan(300);
      const get = await fetch(await bucket.signUrl('page.html'));
      expect(get.headers.get('content-disposition')).toBe('attachment');
      await get.arrayBuffer();
      await bucket.delete('page.html');
    } finally {
      await bucket.close();
    }
  });
});

describe('[4.3] sealed fields', () => {
  it('[4.3.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketS3Config, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual([
      'accessKeyId',
      'endpoint',
      'forcePathStyle',
      'name',
      'prefix',
      'region',
      'secretAccessKey',
      'shouldCreate',
    ]);
  });
});
