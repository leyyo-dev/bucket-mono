import {
  BUCKET_SEAWEEDFS_CONFIG,
  BucketSeaweedfs,
  BucketSeaweedfsConfig,
} from '@leyyo/bucket-seaweedfs';
import { s3VendorSuite } from '../../s3/test/vendor-suite.ts';

// The tests of every vendor on the S3 driver, with what this vendor differs in.
s3VendorSuite({
  label: 'SeaweedFS',
  tech: 'seaweedfs',
  driver: BucketSeaweedfs,
  configToken: BUCKET_SEAWEEDFS_CONFIG,
  configClass: BucketSeaweedfsConfig,
  prefix: 'BUCKET_SEAWEEDFS',
  realRun: {
    package: '@leyyo/bucket-seaweedfs',
    target: 'SeaweedFS (chrislusf/seaweedfs:latest)',
    kind: 'container',
  },
  preset: {
    forcePathStyle: true,
    region: 'us-east-1',
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  },
  gaps: {
    'bucket-t47': 'SeaweedFS takes application/octet-stream as no type and sniffs the content',
  },
});
