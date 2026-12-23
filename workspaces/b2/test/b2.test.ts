import { BUCKET_B2_CONFIG, BucketB2, BucketB2Config } from '@leyyo/bucket-b2';
import { s3VendorSuite } from '../../s3/test/vendor-suite.ts';

// The tests of every vendor on the S3 driver, with what this vendor differs in.
s3VendorSuite({
  label: 'Backblaze B2',
  tech: 'b2',
  driver: BucketB2,
  configToken: BUCKET_B2_CONFIG,
  configClass: BucketB2Config,
  prefix: 'BUCKET_B2',
  realRun: {
    package: '@leyyo/bucket-b2',
    target: 'Backblaze B2 (S3-compatible API)',
    kind: 'account',
  },
  preset: {
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  },
});
