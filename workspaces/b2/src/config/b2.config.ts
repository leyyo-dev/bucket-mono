import { BucketS3CommonConfig, type BucketS3Options } from '@leyyo/bucket-s3';
import { Config } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketB2Config`, its token in `.configure(...)`. */
export const BUCKET_B2_CONFIG = FQN.of('BucketB2Config');

/**
 * The options of a Backblaze B2 bucket: those of every S3 driver; `endpoint` is required, e.g.
 * `https://s3.<region>.backblazeb2.com`.
 */
export type BucketB2Options = BucketS3Options;

/**
 * The config of a Backblaze B2 bucket, `BUCKET_B2_*` (`_NAME`, `_ENDPOINT`, `_REGION`,
 * `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE`, `_PREFIX`, ...), read only when a
 * bucket uses it (`.configure(BUCKET_B2_CONFIG)`). Its own keys, with no fallback and no aliases:
 * the variables of the AWS SDK name AWS (`dsr.5.7`).
 */
@Config(BUCKET_B2_CONFIG, { prefix: 'BUCKET_B2', onDemand: true })
export class BucketB2Config extends BucketS3CommonConfig {}
