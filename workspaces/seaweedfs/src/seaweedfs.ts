import type { HookSet } from '@leyyo/core';
import type { s3 } from '@leyyo/bucket-s3/sdk';
import { BucketS3, type BucketS3Native } from '@leyyo/bucket-s3';
import { BucketSetup, type BucketSettings, type BucketHook } from '@leyyo/bucket';
import { BucketSeaweedfsConfig, type BucketSeaweedfsOptions } from './config/seaweedfs.config.ts';

type S3ClientConfig = s3.S3ClientConfig;

/**
 * The setup of `BucketSeaweedfs`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`.
 */
export class BucketSeaweedfsSetup extends BucketSetup<
  BucketSeaweedfs,
  BucketSeaweedfsOptions,
  BucketSeaweedfsOptions,
  BucketS3Native
> {}

/**
 * A bucket of the S3 gateway of SeaweedFS, on the S3 driver: `BucketSeaweedfs.create().configure(BUCKET_SEAWEEDFS_CONFIG).attach()`
 * reads `BUCKET_SEAWEEDFS_*`, `BucketSeaweedfs.create('avatars').configure({ name: 'avatars', endpoint, accessKeyId, secretAccessKey }).attach()` takes the options. SeaweedFS keeps `If-None-Match: *`, so `put` with `canOverwrite: false` is atomic.
 */
export class BucketSeaweedfs extends BucketS3 {
  /** The setup of a SeaweedFS bucket. */
  static override create(name?: string): BucketSeaweedfsSetup {
    return new BucketSeaweedfsSetup(
      name,
      (settings, n, library, hooks) =>
        new BucketSeaweedfs('seaweedfs', n, settings, library, hooks),
      BucketSeaweedfsConfig,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<BucketSeaweedfsOptions, BucketSeaweedfsOptions>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /** What SeaweedFS needs on top of the SDK's defaults; the options win over it. */
  protected override get preset(): Partial<S3ClientConfig> {
    return {
      forcePathStyle: true,
      region: 'us-east-1',
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
  }

  /** SeaweedFS keeps `If-None-Match: *` on a put. */
  protected override get hasConditionalPut(): boolean {
    return true;
  }

  /** SeaweedFS keeps `If-None-Match: *` on a copy. */
  protected override get hasConditionalCopy(): boolean {
    return true;
  }
}
