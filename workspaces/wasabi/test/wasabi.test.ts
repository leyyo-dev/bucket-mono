import { BUCKET_WASABI_CONFIG, BucketWasabi, BucketWasabiConfig } from '@leyyo/bucket-wasabi';
import { s3VendorSuite } from '../../s3/test/vendor-suite.ts';

// The tests of every vendor on the S3 driver, with what this vendor differs in.
s3VendorSuite({
  label: 'Wasabi',
  tech: 'wasabi',
  driver: BucketWasabi,
  configToken: BUCKET_WASABI_CONFIG,
  configClass: BucketWasabiConfig,
  prefix: 'BUCKET_WASABI',
  realRun: {
    package: '@leyyo/bucket-wasabi',
    target: 'Wasabi (S3-compatible API)',
    kind: 'account',
  },
  preset: {
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  },
});
