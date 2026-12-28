import './leyyo/guard.ts';

export { BucketS3, BucketS3Setup, type BucketS3Native } from './s3.ts';
export {
  BUCKET_S3_CONFIG,
  BucketS3CommonConfig,
  BucketS3Config,
  type BucketS3Options,
} from './config/s3.config.ts';
// The AWS SDK is not re-exported here: importing the driver loads none. It comes from
// `@leyyo/bucket-s3/sdk`.
