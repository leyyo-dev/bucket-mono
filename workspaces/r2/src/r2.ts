import type { HookSet } from '@leyyo/core';
import type { s3 } from '@leyyo/bucket-s3/sdk';
import { BucketS3, type BucketS3Native } from '@leyyo/bucket-s3';
import { BucketSetup, type BucketSettings, type BucketHook } from '@leyyo/bucket';
import { BucketR2Config, type BucketR2Options } from './config/r2.config.ts';

type S3ClientConfig = s3.S3ClientConfig;

/**
 * The setup of `BucketR2`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`.
 */
export class BucketR2Setup extends BucketSetup<
  BucketR2,
  BucketR2Options,
  BucketR2Options,
  BucketS3Native
> {}

/**
 * A bucket of Cloudflare R2, on the S3 driver: `BucketR2.create().configure(BUCKET_R2_CONFIG).attach()`
 * reads `BUCKET_R2_*`, `BucketR2.create('avatars').configure({ name: 'avatars', endpoint, accessKeyId, secretAccessKey }).attach()` takes the options. Cloudflare R2 keeps `If-None-Match: *`, so `put` with `canOverwrite: false` is atomic.
 */
export class BucketR2 extends BucketS3 {
  /** The setup of a Cloudflare R2 bucket. */
  static override create(name?: string): BucketR2Setup {
    return new BucketR2Setup(
      name,
      (settings, n, library, hooks) => new BucketR2('r2', n, settings, library, hooks),
      BucketR2Config,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<BucketR2Options, BucketR2Options>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /** What Cloudflare R2 needs on top of the SDK's defaults; the options win over it. */
  protected override get preset(): Partial<S3ClientConfig> {
    return {
      region: 'auto',
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
  }

  /** Cloudflare R2 keeps `If-None-Match: *` on a put. */
  protected override get hasConditionalPut(): boolean {
    return true;
  }
}
