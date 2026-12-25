import type { HookSet } from '@leyyo/core';
import type { s3 } from '@leyyo/bucket-s3/sdk';
import { BucketS3, type BucketS3Native } from '@leyyo/bucket-s3';
import { BucketSetup, type BucketSettings, type BucketHook } from '@leyyo/bucket';
import { BucketAwsConfig, type BucketAwsOptions } from './config/aws.config.ts';

type S3ClientConfig = s3.S3ClientConfig;

/**
 * The setup of `BucketAws`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`.
 */
export class BucketAwsSetup extends BucketSetup<
  BucketAws,
  BucketAwsOptions,
  BucketAwsOptions,
  BucketS3Native
> {}

/**
 * A bucket of Amazon S3 itself, on the S3 driver: `BucketAws.create().configure(BUCKET_AWS_CONFIG).attach()`
 * reads `BUCKET_AWS_*`, `BucketAws.create('avatars').configure({ name: 'prod-avatars', region: 'eu-central-1' }).attach()` takes the options. AWS S3 keeps `If-None-Match: *`, so `put` with `canOverwrite: false` is atomic.
 */
export class BucketAws extends BucketS3 {
  /** The setup of a AWS S3 bucket. */
  static override create(name?: string): BucketAwsSetup {
    return new BucketAwsSetup(
      name,
      (settings, n, library, hooks) => new BucketAws('aws', n, settings, library, hooks),
      BucketAwsConfig,
    );
  }

  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<BucketAwsOptions, BucketAwsOptions>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /** What AWS S3 needs on top of the SDK's defaults; the options win over it. */
  protected override get preset(): Partial<S3ClientConfig> {
    return {};
  }

  /** AWS S3 keeps `If-None-Match: *` on a put. */
  protected override get hasConditionalPut(): boolean {
    return true;
  }

  /** AWS S3 keeps `If-None-Match: *` on a copy (documented, not tested here). */
  protected override get hasConditionalCopy(): boolean {
    return true;
  }

  /** AWS has its own endpoint; `endpoint` is optional. */
  protected override get isEndpointRequired(): boolean {
    return false;
  }
}
