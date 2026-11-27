import type { HookSet } from '@leyyo/core';
import type { s3 } from '@leyyo/bucket-s3/sdk';
import { BucketS3, type BucketS3Native } from '@leyyo/bucket-s3';
import { BucketSetup, type BucketSettings, type BucketHook } from '@leyyo/bucket';
import { BucketGarageConfig, type BucketGarageOptions } from './config/garage.config.ts';

type S3ClientConfig = s3.S3ClientConfig;

/**
 * The setup of `BucketGarage`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`.
 */
export class BucketGarageSetup extends BucketSetup<
  BucketGarage,
  BucketGarageOptions,
  BucketGarageOptions,
  BucketS3Native
> {}

/**
 * A bucket of Garage, the geo-distributed storage of Deuxfleurs, on the S3 driver: `BucketGarage.create().configure(BUCKET_GARAGE_CONFIG).attach()`
 * reads `BUCKET_GARAGE_*`, `BucketGarage.create('avatars').configure({ name: 'avatars', endpoint, accessKeyId, secretAccessKey }).attach()` takes the options. Garage is not known to keep `If-None-Match: *`, so `put` with `canOverwrite: false` checks the target first.
 */
export class BucketGarage extends BucketS3 {
  /** The setup of a Garage bucket. */
  static override create(name?: string): BucketGarageSetup {
    return new BucketGarageSetup(
      name,
      (settings, n, library, hooks) => new BucketGarage('garage', n, settings, library, hooks),
      BucketGarageConfig,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<BucketGarageOptions, BucketGarageOptions>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /** What Garage needs on top of the SDK's defaults; the options win over it. */
  protected override get preset(): Partial<S3ClientConfig> {
    return {
      forcePathStyle: true,
      region: 'garage',
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
  }
}
