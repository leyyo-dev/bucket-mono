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
  preset: { forcePathStyle: true, region: 'us-east-1' },
});
