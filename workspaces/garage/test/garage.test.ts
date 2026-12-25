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
  realRun: {
    package: '@leyyo/bucket-garage',
    target: 'Garage 2.1.0 (dxflrs/garage:v2.1.0)',
    kind: 'container',
  },
  gaps: {
    'bucket-t377':
      'Garage drops the open uploads of a key once a newer version of the object is complete',
  },
  preset: {
    forcePathStyle: true,
    region: 'garage',
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  },
});
