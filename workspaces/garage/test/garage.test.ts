import { BUCKET_GARAGE_CONFIG, BucketGarage, BucketGarageConfig } from '@leyyo/bucket-garage';
import { s3VendorSuite } from '../../s3/test/vendor-suite.ts';

// The tests of every vendor on the S3 driver, with what this vendor differs in.
s3VendorSuite({
  label: 'Garage',
  tech: 'garage',
  driver: BucketGarage,
  configToken: BUCKET_GARAGE_CONFIG,
  configClass: BucketGarageConfig,
  prefix: 'BUCKET_GARAGE',
  preset: {
    forcePathStyle: true,
    region: 'garage',
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  },
});
