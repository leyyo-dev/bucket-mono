import { BucketS3CommonConfig, type BucketS3Options } from '@leyyo/bucket-s3';
import { Config } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketMinioConfig`, its token in `.configure(...)`. */
export const BUCKET_MINIO_CONFIG = FQN.of('BucketMinioConfig');

/**
 * The options of a MinIO bucket: those of every S3 driver; `endpoint` is required, e.g.
 * `http://minio:9000`.
 */
export type BucketMinioOptions = BucketS3Options;

/**
 * The config of a MinIO bucket, `BUCKET_MINIO_*` (`_NAME`, `_ENDPOINT`, `_REGION`,
 * `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE`, `_PREFIX`, ...), read only when a
 * bucket uses it (`.configure(BUCKET_MINIO_CONFIG)`). Its own keys, with no fallback and no aliases:
 * the variables of the AWS SDK name AWS (`dsr.5.7`).
 */
@Config(BUCKET_MINIO_CONFIG, { prefix: 'BUCKET_MINIO', onDemand: true })
export class BucketMinioConfig extends BucketS3CommonConfig {}
