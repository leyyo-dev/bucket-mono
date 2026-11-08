import './guard.ts';

export { BucketGcs, BucketGcsSetup, type BucketGcsNative } from './gcs.ts';
export { BUCKET_GCS_CONFIG, BucketGcsConfig, type BucketGcsOptions } from './config/gcs.config.ts';
// The only Google Cloud Storage client of the process; applications import it from here.
export * as gcs from '@google-cloud/storage';
