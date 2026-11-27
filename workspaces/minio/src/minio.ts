import type { HookSet } from '@leyyo/core';
import type { s3 } from '@leyyo/bucket-s3/sdk';
import { BucketS3, type BucketS3Native } from '@leyyo/bucket-s3';
import { BucketSetup, type BucketSettings, type BucketHook } from '@leyyo/bucket';
import { BucketMinioConfig, type BucketMinioOptions } from './config/minio.config.ts';

type S3ClientConfig = s3.S3ClientConfig;

/**
 * The setup of `BucketMinio`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`.
 */
export class BucketMinioSetup extends BucketSetup<
  BucketMinio,
  BucketMinioOptions,
  BucketMinioOptions,
  BucketS3Native
> {}

/**
 * A bucket of MinIO and its community forks, on the S3 driver: `BucketMinio.create().configure(BUCKET_MINIO_CONFIG).attach()`
 * reads `BUCKET_MINIO_*`, `BucketMinio.create('avatars').configure({ name: 'avatars', endpoint, accessKeyId, secretAccessKey }).attach()` takes the options. MinIO keeps `If-None-Match: *`, so `put` with `canOverwrite: false` is atomic.
 */
export class BucketMinio extends BucketS3 {
  /** The setup of a MinIO bucket. */
  static override create(name?: string): BucketMinioSetup {
    return new BucketMinioSetup(
      name,
      (settings, n, library, hooks) => new BucketMinio('minio', n, settings, library, hooks),
      BucketMinioConfig,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<BucketMinioOptions, BucketMinioOptions>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /** What MinIO needs on top of the SDK's defaults; the options win over it. */
  protected override get preset(): Partial<S3ClientConfig> {
    return { forcePathStyle: true, region: 'us-east-1' };
  }

  /** MinIO keeps `If-None-Match: *` on a put. */
  protected override get hasConditionalPut(): boolean {
    return true;
  }
}
