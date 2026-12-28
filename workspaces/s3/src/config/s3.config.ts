import { BucketCommonConfig, type BucketOptions } from '@leyyo/bucket';
import { Config, Field, Sealed, Secret } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketS3Config`, its token in `.configure(...)`. */
export const BUCKET_S3_CONFIG = FQN.of('BucketS3Config');

/**
 * The options of a bucket on an S3 API: the generic driver and every vendor driver built on it
 * (`@leyyo/bucket-aws`, `-minio`, `-r2`, ...). The other options of the AWS SDK client go to
 * `.native(...)`.
 */
export interface BucketS3Options extends BucketOptions {
  /** The bucket in the storage. */
  readonly name: string;
  /** The address of the S3 API, e.g. `http://localhost:9000`; AWS's own when missing (AWS only). */
  readonly endpoint?: string | undefined;
  /** The region; the vendor's default when missing. */
  readonly region?: string | undefined;
  /**
   * The access key; with `secretAccessKey` (one without the other is a `DeveloperError`). Without
   * both, the SDK's default chain gives the credentials (environment, profile, instance role).
   */
  readonly accessKeyId?: string | undefined;
  /** The secret of the access key. */
  readonly secretAccessKey?: string | undefined;
  /** Path-style addresses (`endpoint/bucket/key`); the vendor's default when missing. */
  readonly forcePathStyle?: boolean | undefined;
}

/**
 * The fields of an S3 driver's config, `<PREFIX>_ENDPOINT`, `_REGION`, `_ACCESS_KEY_ID`,
 * `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE` and those every bucket shares (`_NAME`, `_PREFIX`,
 * ...). A vendor driver's config class extends it under its own `@Config` (`dsr.5.7`).
 */
export class BucketS3CommonConfig extends BucketCommonConfig implements BucketS3Options {
  /** The address of the S3 API. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  endpoint: string | undefined;
  /** The region; the vendor's default when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  region: string | undefined;
  /** The access key, a secret; the SDK's default chain without it. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  accessKeyId: string | undefined;
  /** The secret of the access key. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  secretAccessKey: string | undefined;
  /** Path-style addresses; the vendor's default when missing. */
  @Field('boolean | undefined')
  @Sealed()
  forcePathStyle: boolean | undefined;
}

/**
 * The config of the generic S3 driver, `BUCKET_S3_*`, read only when a bucket uses it
 * (`.configure(BUCKET_S3_CONFIG)`): an S3-compatible storage that has no driver of its own. The
 * SDK's variables name AWS, so there are no aliases; `@leyyo/bucket-aws` has them.
 */
@Config(BUCKET_S3_CONFIG, { prefix: 'BUCKET_S3', onDemand: true })
export class BucketS3Config extends BucketS3CommonConfig {}
