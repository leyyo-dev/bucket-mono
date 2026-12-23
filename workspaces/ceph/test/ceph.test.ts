import { BUCKET_CEPH_CONFIG, BucketCeph, BucketCephConfig } from '@leyyo/bucket-ceph';
import { s3VendorSuite } from '../../s3/test/vendor-suite.ts';

// The tests of every vendor on the S3 driver, with what this vendor differs in.
s3VendorSuite({
  label: 'Ceph RGW',
  tech: 'ceph',
  driver: BucketCeph,
  configToken: BUCKET_CEPH_CONFIG,
  configClass: BucketCephConfig,
  prefix: 'BUCKET_CEPH',
  realRun: {
    package: '@leyyo/bucket-ceph',
    target: 'Ceph Object Gateway (quay.io/ceph/demo:latest)',
    kind: 'container',
  },
  preset: {
    forcePathStyle: true,
    region: 'us-east-1',
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  },
});
