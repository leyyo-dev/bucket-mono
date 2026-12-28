import { BucketCommonConfig } from '@leyyo/bucket';
import type { BucketS3Options } from '@leyyo/bucket-s3';
import { Alias, Config, Field, Sealed } from '@leyyo/core';
import { awsCredentials, type AwsCredentialsOptions } from '@leyyo/cloud-aws';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketAwsConfig`, its token in `.configure(...)`. */
export const BUCKET_AWS_CONFIG = FQN.of('BucketAwsConfig');

/**
 * The options of an AWS S3 bucket: those of every S3 driver and the credentials of
 * `@leyyo/cloud-aws` (keys, profile, role, web identity). Without an endpoint the client takes
 * AWS's own; without credentials, the SDK's default chain (environment, profile, IRSA, instance
 * role).
 */
export interface BucketAwsOptions extends BucketS3Options, AwsCredentialsOptions {}

/**
 * The config of an AWS S3 bucket, `BUCKET_AWS_*`, read only when a bucket uses it
 * (`.configure(BUCKET_AWS_CONFIG)`). The variables the AWS SDK reads itself are aliases:
 * `AWS_REGION`, and `AWS_ENDPOINT_URL_S3` or `AWS_ENDPOINT_URL`. The credential fields come from
 * `@leyyo/cloud-aws` (`BUCKET_AWS_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_SESSION_TOKEN`,
 * `_PROFILE`, `_ROLE_ARN`, `_ROLE_SESSION_NAME`, `_EXTERNAL_ID`, `_WEB_IDENTITY_TOKEN_FILE`), or
 * the SDK's default chain without them.
 */
@Config(BUCKET_AWS_CONFIG, { prefix: 'BUCKET_AWS', onDemand: true })
export class BucketAwsConfig
  extends awsCredentials.fieldsOf(BucketCommonConfig)
  implements BucketAwsOptions
{
  /** `BUCKET_AWS_ENDPOINT`, else `AWS_ENDPOINT_URL_S3` or `AWS_ENDPOINT_URL`: another endpoint. */
  @Field('leyyo.core.PlainText | undefined')
  @Alias('AWS_ENDPOINT_URL_S3', 'AWS_ENDPOINT_URL')
  @Sealed()
  endpoint: string | undefined;
  /** `BUCKET_AWS_FORCE_PATH_STYLE`: path-style addresses; virtual-host style when missing. */
  @Field('boolean | undefined')
  @Sealed()
  forcePathStyle: boolean | undefined;
}
