import type { HookSet } from '@leyyo/core';
import type { s3 } from '@leyyo/bucket-s3/sdk';
import { BucketS3, type BucketS3Native } from '@leyyo/bucket-s3';
import { BucketSetup, type BucketSettings, type BucketHook } from '@leyyo/bucket';
import { BucketWasabiConfig, type BucketWasabiOptions } from './config/wasabi.config.ts';

type S3ClientConfig = s3.S3ClientConfig;

/**
 * The setup of `BucketWasabi`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`.
 */
export class BucketWasabiSetup extends BucketSetup<
  BucketWasabi,
  BucketWasabiOptions,
  BucketWasabiOptions,
  BucketS3Native
> {}

/**
 * A bucket of Wasabi, on the S3 driver: `BucketWasabi.create().configure(BUCKET_WASABI_CONFIG).attach()`
 * reads `BUCKET_WASABI_*`, `BucketWasabi.create('avatars').configure({ name: 'avatars', endpoint, accessKeyId, secretAccessKey }).attach()` takes the options. Wasabi is not known to keep `If-None-Match: *`, so `put` with `canOverwrite: false` checks the target first.
 */
export class BucketWasabi extends BucketS3 {
  /** The setup of a Wasabi bucket. */
  static override create(name?: string): BucketWasabiSetup {
    return new BucketWasabiSetup(
      name,
      (settings, n, library, hooks) => new BucketWasabi('wasabi', n, settings, library, hooks),
      BucketWasabiConfig,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<BucketWasabiOptions, BucketWasabiOptions>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /** What Wasabi needs on top of the SDK's defaults; the options win over it. */
  protected override get preset(): Partial<S3ClientConfig> {
    return {
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
  }
}
