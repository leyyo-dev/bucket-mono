import { BucketS3CommonConfig, type BucketS3Options } from '@leyyo/bucket-s3';
import { Config } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketSpacesConfig`, its token in `.configure(...)`. */
export const BUCKET_SPACES_CONFIG = FQN.of('BucketSpacesConfig');

/**
 * The options of a DigitalOcean Spaces bucket: those of every S3 driver; `endpoint` is required, e.g.
 * `https://<region>.digitaloceanspaces.com`.
 */
export type BucketSpacesOptions = BucketS3Options;

/**
 * The config of a DigitalOcean Spaces bucket, `BUCKET_SPACES_*` (`_NAME`, `_ENDPOINT`, `_REGION`,
 * `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE`, `_PREFIX`, ...), read only when a
 * bucket uses it (`.configure(BUCKET_SPACES_CONFIG)`). Its own keys, with no fallback and no aliases:
 * the variables of the AWS SDK name AWS (`dsr.5.7`).
 */
@Config(BUCKET_SPACES_CONFIG, { prefix: 'BUCKET_SPACES', onDemand: true })
export class BucketSpacesConfig extends BucketS3CommonConfig {}
