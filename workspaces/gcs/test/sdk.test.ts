import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';

/** The SDK modules loaded so far. */
const loaded = vi.hoisted(() => new Set<string>());

// A stand-in of the SDK module that tells when it is loaded.
vi.mock('@google-cloud/storage', () => {
  loaded.add('storage');
  return { Storage: () => undefined };
});

describe('the entries of the GCS driver', () => {
  test('[bucket-t283] the main entry loads no SDK; the SDK comes from /sdk', async () => {
    const driver = await import('@leyyo/bucket-gcs');
    assert.equal(typeof driver.BucketGcs.create, 'function');
    assert.equal('gcs' in driver, false);
    assert.deepEqual([...loaded], []);
    const sdk = await import('@leyyo/bucket-gcs/sdk');
    assert.equal(typeof sdk.gcs.Storage, 'function');
    assert.deepEqual([...loaded], ['storage']);
  });
});
