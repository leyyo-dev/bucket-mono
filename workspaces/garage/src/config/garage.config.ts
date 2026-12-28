import { BucketS3CommonConfig, type BucketS3Options } from '@leyyo/bucket-s3';
import { Config } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketGarageConfig`, its token in `.configure(...)`. */
export const BUCKET_GARAGE_CONFIG = FQN.of('BucketGarageConfig');

/**
 * The options of a Garage bucket: those of every S3 driver; `endpoint` is required, e.g.
 * `http://garage:3900`.
 */
export type BucketGarageOptions = BucketS3Options;

/**
 * The config of a Garage bucket, `BUCKET_GARAGE_*` (`_NAME`, `_ENDPOINT`, `_REGION`,
 * `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE`, `_PREFIX`, ...), read only when a
 * bucket uses it (`.configure(BUCKET_GARAGE_CONFIG)`). Its own keys, with no fallback and no aliases:
 * the variables of the AWS SDK name AWS (`dsr.5.7`).
 */
@Config(BUCKET_GARAGE_CONFIG, { prefix: 'BUCKET_GARAGE', onDemand: true })
export class BucketGarageConfig extends BucketS3CommonConfig {}
