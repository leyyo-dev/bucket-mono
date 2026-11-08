import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, DeveloperError, envSource } from '@leyyo/core';
import { buckets } from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import { BUCKET_CEPH_CONFIG, BucketCeph } from '@leyyo/bucket-ceph';

afterEach(() => {
  buckets.$testReset();
});

/** The client config a bucket builds when it opens. */
function clientConfigOf(bucket: BucketCeph): Record<string, unknown> {
  return (bucket as unknown as { _configOf(): Record<string, unknown> })._configOf();
}

describe('[2.1] setup', () => {
  it('[2.1.1] the preset of Ceph RGW, the options over it; an endpoint is needed', async () => {
    const bucket = BucketCeph.create('preset')
      .configure({ name: 'x', endpoint: 'http://s3:9000', region: 'eu-1' })
      .attach();
    expect(bucket.tech).toBe('ceph');
    expect(clientConfigOf(bucket)).toMatchObject({
      ...{
        forcePathStyle: true,
        region: 'us-east-1',
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      },
      region: 'eu-1',
    });
    const none = BucketCeph.create('none').configure({ name: 'x' }).attach();
    const error = await none.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error instanceof DeveloperError ? error.code : undefined).toBe(
      'leyyo.bucket.invalid-options',
    );
  });
});

// The suite runs when BUCKET_CEPH_ENDPOINT is set, with _NAME, _REGION, _ACCESS_KEY_ID and
// _SECRET_ACCESS_KEY (the Docker catalog's "Env" block of the container); skipped otherwise.
const env = (key: string): string | undefined => process.env[`BUCKET_CEPH_${key}`];
describe.skipIf(env('ENDPOINT') === undefined)('[2.2] suite', () => {
  bucketSuite(22, {
    attach: (name, prefix) =>
      BucketCeph.create(name)
        .configure({
          name: env('NAME') ?? 'leyyo-test',
          prefix,
          shouldCreate: true,
          endpoint: env('ENDPOINT'),
          region: env('REGION'),
          accessKeyId: env('ACCESS_KEY_ID'),
          secretAccessKey: env('SECRET_ACCESS_KEY'),
        })
        .attach(),
    fetchLink: fetch,
  });
});

describe('[3.1] config', () => {
  afterEach(() => {
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[3.1.1] the main bucket reads BUCKET_CEPH_*, another name its own keys', () => {
    vi.stubEnv('BUCKET_CEPH_NAME', 'files');
    vi.stubEnv('BUCKET_CEPH_ENDPOINT', 'http://s3:9000');
    vi.stubEnv('BUCKET_CEPH_ACCESS_KEY_ID', 'id');
    vi.stubEnv('BUCKET_CEPH_AVATARS_NAME', 'avatars');
    vi.stubEnv('BUCKET_CEPH_AVATARS_ENDPOINT', 'http://other:9000');
    const main = BucketCeph.create().configure(BUCKET_CEPH_CONFIG).attach();
    const avatars = BucketCeph.create('avatars').configure(BUCKET_CEPH_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(main.$leyyo.options()).toMatchObject({
      name: 'files',
      endpoint: 'http://s3:9000',
      accessKeyId: 'id',
    });
    expect(avatars.$leyyo.options()).toMatchObject({
      name: 'avatars',
      endpoint: 'http://other:9000',
    });
  });
});
