/**
 * The AWS SDK the S3 drivers use, for applications and the vendor drivers that need it:
 * `import { s3, Upload, getSignedUrl } from '@leyyo/bucket-s3/sdk'`. Kept out of the main entry,
 * so importing a driver loads no SDK; the driver loads it when its bucket opens. The only AWS S3
 * SDK of the process.
 */
export * as s3 from '@aws-sdk/client-s3';
export { Upload } from '@aws-sdk/lib-storage';
export { getSignedUrl } from '@aws-sdk/s3-request-presigner';
