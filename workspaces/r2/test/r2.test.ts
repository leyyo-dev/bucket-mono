import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, DeveloperError, envSource } from '@leyyo/core';
import { buckets } from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import { BUCKET_R2_CONFIG, BucketR2 } from '@leyyo/bucket-r2';

afterEach(() => {
  buckets.$testReset();
});

/** The client config a bucket builds when it opens. */
function clientConfigOf(bucket: BucketR2): Record<string, unknown> {
  return (bucket as unknown as { _configOf(): Record<string, unknown> })._configOf();
}

describe('[2.1] setup', () => {
  it('[2.1.1] the preset of Cloudflare R2, the options over it; an endpoint is needed', async () => {
    const bucket = BucketR2.create('preset')
      .configure({ name: 'x', endpoint: 'http://s3:9000', region: 'eu-1' })
      .attach();
    expect(bucket.tech).toBe('r2');
    expect(clientConfigOf(bucket)).toMatchObject({
      ...{
        region: 'auto',
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      },
      region: 'eu-1',
    });
    const none = BucketR2.create('none').configure({ name: 'x' }).attach();
    const error = await none.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error instanceof DeveloperError ? error.code : undefined).toBe(
      'leyyo.bucket.invalid-options',
    );
  });
});

// The suite runs when BUCKET_R2_ENDPOINT is set, with _NAME, _REGION, _ACCESS_KEY_ID and
// _SECRET_ACCESS_KEY (the Docker catalog's "Env" block of the container); skipped otherwise.
const env = (key: string): string | undefined => process.env[`BUCKET_R2_${key}`];
describe.skipIf(env('ENDPOINT') === undefined)('[2.2] suite', () => {
  bucketSuite(22, {
    attach: (name, prefix) =>
      BucketR2.create(name)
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

  it('[3.1.1] the main bucket reads BUCKET_R2_*, another name its own keys', () => {
    vi.stubEnv('BUCKET_R2_NAME', 'files');
    vi.stubEnv('BUCKET_R2_ENDPOINT', 'http://s3:9000');
    vi.stubEnv('BUCKET_R2_ACCESS_KEY_ID', 'id');
    vi.stubEnv('BUCKET_R2_AVATARS_NAME', 'avatars');
    vi.stubEnv('BUCKET_R2_AVATARS_ENDPOINT', 'http://other:9000');
    const main = BucketR2.create().configure(BUCKET_R2_CONFIG).attach();
    const avatars = BucketR2.create('avatars').configure(BUCKET_R2_CONFIG).attach();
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
