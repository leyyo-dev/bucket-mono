import { BUCKET_SPACES_CONFIG, BucketSpaces, BucketSpacesConfig } from '@leyyo/bucket-spaces';
import { s3VendorSuite } from '../../s3/test/vendor-suite.ts';

// The tests of every vendor on the S3 driver, with what this vendor differs in.
s3VendorSuite({
  label: 'DigitalOcean Spaces',
  tech: 'spaces',
  driver: BucketSpaces,
  configToken: BUCKET_SPACES_CONFIG,
  configClass: BucketSpacesConfig,
  prefix: 'BUCKET_SPACES',
  realRun: {
    package: '@leyyo/bucket-spaces',
    target: 'DigitalOcean Spaces (S3-compatible API)',
    kind: 'account',
  },
  preset: {
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  },
});
