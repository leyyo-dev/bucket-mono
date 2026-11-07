import './guard.ts';

export { GcsBucket, GcsSetup, type GcsSetupOptions } from './gcs.ts';
// The only Google Cloud Storage client of the process; applications import it from here.
export * as gcs from '@google-cloud/storage';
