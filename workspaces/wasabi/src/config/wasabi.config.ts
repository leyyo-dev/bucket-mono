import { BucketS3CommonConfig, type BucketS3Options } from '@leyyo/bucket-s3';
import { Config } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketWasabiConfig`, its token in `.configure(...)`. */
export const BUCKET_WASABI_CONFIG = FQN.of('BucketWasabiConfig');

/**
 * The options of a Wasabi bucket: those of every S3 driver; `endpoint` is required, e.g.
 * `https://s3.<region>.wasabisys.com`.
 */
export type BucketWasabiOptions = BucketS3Options;

/**
 * The config of a Wasabi bucket, `BUCKET_WASABI_*` (`_NAME`, `_ENDPOINT`, `_REGION`,
 * `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE`, `_PREFIX`, ...), read only when a
 * bucket uses it (`.configure(BUCKET_WASABI_CONFIG)`). Its own keys, with no fallback and no aliases:
 * the variables of the AWS SDK name AWS (`dsr.5.7`).
 */
@Config(BUCKET_WASABI_CONFIG, { prefix: 'BUCKET_WASABI', onDemand: true })
export class BucketWasabiConfig extends BucketS3CommonConfig {}
