import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';

/** The SDK modules loaded so far. */
const loaded = vi.hoisted(() => new Set<string>());

// Stand-ins of the SDK modules that tell when they are loaded.
vi.mock('@aws-sdk/client-s3', () => {
  loaded.add('client-s3');
  return { S3Client: () => undefined };
});
vi.mock('@aws-sdk/lib-storage', () => {
  loaded.add('lib-storage');
  return { Upload: () => undefined };
});
vi.mock('@aws-sdk/s3-request-presigner', () => {
  loaded.add('presigner');
  return { getSignedUrl: () => undefined };
});

describe('the entries of the S3 driver', () => {
  test('[bucket-t281] the main entry loads no SDK; the SDK comes from /sdk', async () => {
    const driver = await import('@leyyo/bucket-s3');
    assert.equal(typeof driver.BucketS3.create, 'function');
    assert.equal('s3' in driver, false);
    assert.equal('Upload' in driver, false);
    assert.deepEqual([...loaded], []);
    const sdk = await import('@leyyo/bucket-s3/sdk');
    assert.equal(typeof sdk.s3.S3Client, 'function');
    assert.equal(typeof sdk.Upload, 'function');
    assert.equal(typeof sdk.getSignedUrl, 'function');
    assert.deepEqual([...loaded].sort(), ['client-s3', 'lib-storage', 'presigner']);
  });
});
