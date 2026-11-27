import type { HookSet } from '@leyyo/core';
import type { s3 } from '@leyyo/bucket-s3/sdk';
import { BucketS3, type BucketS3Native } from '@leyyo/bucket-s3';
import { BucketSetup, type BucketSettings, type BucketHook } from '@leyyo/bucket';
import { BucketCephConfig, type BucketCephOptions } from './config/ceph.config.ts';

type S3ClientConfig = s3.S3ClientConfig;

/**
 * The setup of `BucketCeph`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`.
 */
export class BucketCephSetup extends BucketSetup<
  BucketCeph,
  BucketCephOptions,
  BucketCephOptions,
  BucketS3Native
> {}

/**
 * A bucket of the RADOS Gateway of Ceph, on the S3 driver: `BucketCeph.create().configure(BUCKET_CEPH_CONFIG).attach()`
 * reads `BUCKET_CEPH_*`, `BucketCeph.create('avatars').configure({ name: 'avatars', endpoint, accessKeyId, secretAccessKey }).attach()` takes the options. Ceph RGW is not known to keep `If-None-Match: *`, so `put` with `canOverwrite: false` checks the target first.
 */
export class BucketCeph extends BucketS3 {
  /** The setup of a Ceph RGW bucket. */
  static override create(name?: string): BucketCephSetup {
    return new BucketCephSetup(
      name,
      (settings, n, library, hooks) => new BucketCeph('ceph', n, settings, library, hooks),
      BucketCephConfig,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<BucketCephOptions, BucketCephOptions>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /** What Ceph RGW needs on top of the SDK's defaults; the options win over it. */
  protected override get preset(): Partial<S3ClientConfig> {
    return {
      forcePathStyle: true,
      region: 'us-east-1',
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
  }
}
