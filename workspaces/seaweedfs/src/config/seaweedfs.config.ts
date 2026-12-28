import { BucketS3CommonConfig, type BucketS3Options } from '@leyyo/bucket-s3';
import { Config } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketSeaweedfsConfig`, its token in `.configure(...)`. */
export const BUCKET_SEAWEEDFS_CONFIG = FQN.of('BucketSeaweedfsConfig');

/**
 * The options of a SeaweedFS bucket: those of every S3 driver; `endpoint` is required, e.g.
 * `http://seaweedfs:8333`.
 */
export type BucketSeaweedfsOptions = BucketS3Options;

/**
 * The config of a SeaweedFS bucket, `BUCKET_SEAWEEDFS_*` (`_NAME`, `_ENDPOINT`, `_REGION`,
 * `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE`, `_PREFIX`, ...), read only when a
 * bucket uses it (`.configure(BUCKET_SEAWEEDFS_CONFIG)`). Its own keys, with no fallback and no aliases:
 * the variables of the AWS SDK name AWS (`dsr.5.7`).
 */
@Config(BUCKET_SEAWEEDFS_CONFIG, { prefix: 'BUCKET_SEAWEEDFS', onDemand: true })
export class BucketSeaweedfsConfig extends BucketS3CommonConfig {}
