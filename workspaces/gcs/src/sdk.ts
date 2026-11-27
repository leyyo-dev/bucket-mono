/**
 * The Google Cloud Storage library the driver uses, for applications that need it:
 * `import { gcs } from '@leyyo/bucket-gcs/sdk'`. Kept out of the main entry, so importing the driver
 * loads no SDK; the driver loads it when its bucket opens. The only Google Cloud Storage client of
 * the process.
 */
export * as gcs from '@google-cloud/storage';
