import './guard.ts';
import './literals.ts';

export { S3Bucket, S3Setup, type S3SetupOptions } from './s3.ts';
export { S3VendorItems, type S3Vendor } from './s3-vendor.ts';
// The only AWS S3 SDK of the process; applications import it from here.
export * as s3 from '@aws-sdk/client-s3';
export { Upload } from '@aws-sdk/lib-storage';
export { getSignedUrl } from '@aws-sdk/s3-request-presigner';
