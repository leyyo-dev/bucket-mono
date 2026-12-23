import { BUCKET_MINIO_CONFIG, BucketMinio, BucketMinioConfig } from '@leyyo/bucket-minio';
import { s3VendorSuite } from '../../s3/test/vendor-suite.ts';

// The tests of every vendor on the S3 driver, with what this vendor differs in.
s3VendorSuite({
  label: 'MinIO',
  tech: 'minio',
  driver: BucketMinio,
  configToken: BUCKET_MINIO_CONFIG,
  configClass: BucketMinioConfig,
  prefix: 'BUCKET_MINIO',
  realRun: {
    package: '@leyyo/bucket-minio',
    target: 'MinIO RELEASE.2026-08-04T00-00-00Z (pgsty/minio:RELEASE.2026-08-04T00-00-00Z)',
    kind: 'container',
  },
  preset: { forcePathStyle: true, region: 'us-east-1' },
});
