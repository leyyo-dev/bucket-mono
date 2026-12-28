import { BucketS3CommonConfig, type BucketS3Options } from '@leyyo/bucket-s3';
import { Config } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketR2Config`, its token in `.configure(...)`. */
export const BUCKET_R2_CONFIG = FQN.of('BucketR2Config');

/**
 * The options of a Cloudflare R2 bucket: those of every S3 driver; `endpoint` is required, e.g.
 * `https://<account id>.r2.cloudflarestorage.com`.
 */
export type BucketR2Options = BucketS3Options;

/**
 * The config of a Cloudflare R2 bucket, `BUCKET_R2_*` (`_NAME`, `_ENDPOINT`, `_REGION`,
 * `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE`, `_PREFIX`, ...), read only when a
 * bucket uses it (`.configure(BUCKET_R2_CONFIG)`). Its own keys, with no fallback and no aliases:
 * the variables of the AWS SDK name AWS (`dsr.5.7`).
 */
@Config(BUCKET_R2_CONFIG, { prefix: 'BUCKET_R2', onDemand: true })
export class BucketR2Config extends BucketS3CommonConfig {}
