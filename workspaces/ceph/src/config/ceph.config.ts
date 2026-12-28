import { BucketS3CommonConfig, type BucketS3Options } from '@leyyo/bucket-s3';
import { Config } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketCephConfig`, its token in `.configure(...)`. */
export const BUCKET_CEPH_CONFIG = FQN.of('BucketCephConfig');

/**
 * The options of a Ceph RGW bucket: those of every S3 driver; `endpoint` is required, e.g.
 * `http://ceph-rgw:8080`.
 */
export type BucketCephOptions = BucketS3Options;

/**
 * The config of a Ceph RGW bucket, `BUCKET_CEPH_*` (`_NAME`, `_ENDPOINT`, `_REGION`,
 * `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE`, `_PREFIX`, ...), read only when a
 * bucket uses it (`.configure(BUCKET_CEPH_CONFIG)`). Its own keys, with no fallback and no aliases:
 * the variables of the AWS SDK name AWS (`dsr.5.7`).
 */
@Config(BUCKET_CEPH_CONFIG, { prefix: 'BUCKET_CEPH', onDemand: true })
export class BucketCephConfig extends BucketS3CommonConfig {}
