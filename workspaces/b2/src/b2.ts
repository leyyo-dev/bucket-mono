import type { HookSet } from '@leyyo/core';
import type { s3 } from '@leyyo/bucket-s3/sdk';
import { BucketS3, type BucketS3Native } from '@leyyo/bucket-s3';
import { BucketSetup, type BucketSettings, type BucketHook } from '@leyyo/bucket';
import { BucketB2Config, type BucketB2Options } from './config/b2.config.ts';

type S3ClientConfig = s3.S3ClientConfig;

/**
 * The setup of `BucketB2`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`.
 */
export class BucketB2Setup extends BucketSetup<
  BucketB2,
  BucketB2Options,
  BucketB2Options,
  BucketS3Native
> {}

/**
 * A bucket of the S3 API of Backblaze B2, on the S3 driver: `BucketB2.create().configure(BUCKET_B2_CONFIG).attach()`
 * reads `BUCKET_B2_*`, `BucketB2.create('avatars').configure({ name: 'avatars', endpoint, accessKeyId, secretAccessKey }).attach()` takes the options. Backblaze B2 is not known to keep `If-None-Match: *`, so `put` with `canOverwrite: false` checks the target first.
 */
export class BucketB2 extends BucketS3 {
  /** The setup of a Backblaze B2 bucket. */
  static override create(name?: string): BucketB2Setup {
    return new BucketB2Setup(
      name,
      (settings, n, library, hooks) => new BucketB2('b2', n, settings, library, hooks),
      BucketB2Config,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<BucketB2Options, BucketB2Options>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /** What Backblaze B2 needs on top of the SDK's defaults; the options win over it. */
  protected override get preset(): Partial<S3ClientConfig> {
    return {
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
  }
}
