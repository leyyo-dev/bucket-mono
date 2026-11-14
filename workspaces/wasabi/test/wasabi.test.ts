import { BUCKET_WASABI_CONFIG, BucketWasabi } from '@leyyo/bucket-wasabi';
import { s3VendorSuite } from '../../s3/test/vendor-suite.ts';

// The tests of every vendor on the S3 driver, with what this vendor differs in.
s3VendorSuite({
  label: 'Wasabi',
  tech: 'wasabi',
  driver: BucketWasabi,
  configToken: BUCKET_WASABI_CONFIG,
  prefix: 'BUCKET_WASABI',
  preset: {
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  },
});
