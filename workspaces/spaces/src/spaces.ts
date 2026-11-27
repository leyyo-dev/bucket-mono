import type { HookSet } from '@leyyo/core';
import type { s3 } from '@leyyo/bucket-s3/sdk';
import { BucketS3, type BucketS3Native } from '@leyyo/bucket-s3';
import { BucketSetup, type BucketSettings, type BucketHook } from '@leyyo/bucket';
import { BucketSpacesConfig, type BucketSpacesOptions } from './config/spaces.config.ts';

type S3ClientConfig = s3.S3ClientConfig;

/**
 * The setup of `BucketSpaces`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`.
 */
export class BucketSpacesSetup extends BucketSetup<
  BucketSpaces,
  BucketSpacesOptions,
  BucketSpacesOptions,
  BucketS3Native
> {}

/**
 * A bucket of DigitalOcean Spaces, on the S3 driver: `BucketSpaces.create().configure(BUCKET_SPACES_CONFIG).attach()`
 * reads `BUCKET_SPACES_*`, `BucketSpaces.create('avatars').configure({ name: 'avatars', endpoint, accessKeyId, secretAccessKey }).attach()` takes the options. DigitalOcean Spaces is not known to keep `If-None-Match: *`, so `put` with `canOverwrite: false` checks the target first.
 */
export class BucketSpaces extends BucketS3 {
  /** The setup of a DigitalOcean Spaces bucket. */
  static override create(name?: string): BucketSpacesSetup {
    return new BucketSpacesSetup(
      name,
      (settings, n, library, hooks) => new BucketSpaces('spaces', n, settings, library, hooks),
      BucketSpacesConfig,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<BucketSpacesOptions, BucketSpacesOptions>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /** What DigitalOcean Spaces needs on top of the SDK's defaults; the options win over it. */
  protected override get preset(): Partial<S3ClientConfig> {
    return {
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
  }
}
