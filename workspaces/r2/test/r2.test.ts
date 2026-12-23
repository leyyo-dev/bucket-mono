import { BUCKET_R2_CONFIG, BucketR2, BucketR2Config } from '@leyyo/bucket-r2';
import { s3VendorSuite } from '../../s3/test/vendor-suite.ts';

// The tests of every vendor on the S3 driver, with what this vendor differs in.
s3VendorSuite({
  label: 'Cloudflare R2',
  tech: 'r2',
  driver: BucketR2,
  configToken: BUCKET_R2_CONFIG,
  configClass: BucketR2Config,
  prefix: 'BUCKET_R2',
  realRun: {
    package: '@leyyo/bucket-r2',
    target: 'Cloudflare R2 (S3-compatible API)',
    kind: 'account',
  },
  preset: {
    region: 'auto',
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  },
});
