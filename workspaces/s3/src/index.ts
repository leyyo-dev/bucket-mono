import './guard.ts';

export { BucketS3, BucketS3Setup, type BucketS3Native } from './s3.ts';
export {
  BUCKET_S3_CONFIG,
  BucketS3CommonConfig,
  BucketS3Config,
  type BucketS3Options,
} from './config/s3.config.ts';
// The only AWS S3 SDK of the process; applications and the vendor drivers import it from here.
export * as s3 from '@aws-sdk/client-s3';
export { Upload } from '@aws-sdk/lib-storage';
export { getSignedUrl } from '@aws-sdk/s3-request-presigner';
