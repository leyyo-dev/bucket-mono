import { BucketCommonConfig } from '@leyyo/bucket';
import type { BucketS3Options } from '@leyyo/bucket-s3';
import { Alias, Config, Field, Sealed, Secret } from '@leyyo/core';

/** The FQN of `BucketAwsConfig`, its token in `.configure(...)`. */
export const BUCKET_AWS_CONFIG = 'leyyo.bucket.aws.BucketAwsConfig';

/**
 * The options of an AWS S3 bucket: those of every S3 driver. Without an endpoint the client takes
 * AWS's own; without an access key, the SDK's default chain (environment, profile, instance role).
 */
export type BucketAwsOptions = BucketS3Options;

/**
 * The config of an AWS S3 bucket, `BUCKET_AWS_*`, read only when a bucket uses it
 * (`.configure(BUCKET_AWS_CONFIG)`). The variables the AWS SDK reads itself are aliases:
 * `AWS_REGION`, and `AWS_ENDPOINT_URL_S3` or `AWS_ENDPOINT_URL`. The access key comes from
 * `BUCKET_AWS_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY`, or from the SDK's default chain.
 */
@Config(BUCKET_AWS_CONFIG, { prefix: 'BUCKET_AWS', onDemand: true })
export class BucketAwsConfig extends BucketCommonConfig implements BucketAwsOptions {
  /** `BUCKET_AWS_ENDPOINT`, else `AWS_ENDPOINT_URL_S3` or `AWS_ENDPOINT_URL`: another endpoint. */
  @Field('leyyo.core.PlainText | undefined')
  @Alias('AWS_ENDPOINT_URL_S3', 'AWS_ENDPOINT_URL')
  @Sealed()
  endpoint: string | undefined;
  /** `BUCKET_AWS_REGION`, else `AWS_REGION`: the region. */
  @Field('leyyo.core.PlainText | undefined') @Alias('AWS_REGION') @Sealed() region:
    string | undefined;
  /** `BUCKET_AWS_ACCESS_KEY_ID`: the access key; the SDK's default chain without it. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() accessKeyId: string | undefined;
  /** `BUCKET_AWS_SECRET_ACCESS_KEY`: the secret of the access key. */
  @Field('leyyo.core.PlainText | undefined') @Secret() @Sealed() secretAccessKey:
    string | undefined;
  /** `BUCKET_AWS_FORCE_PATH_STYLE`: path-style addresses; virtual-host style when missing. */
  @Field('boolean | undefined') @Sealed() forcePathStyle: boolean | undefined;
}
