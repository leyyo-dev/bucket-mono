import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';

/** The SDK modules loaded so far. */
const loaded = vi.hoisted(() => new Set<string>());

// Stand-ins of the SDK modules that tell when they are loaded.
vi.mock('@azure/storage-blob', () => {
  loaded.add('storage-blob');
  return { BlobServiceClient: () => undefined };
});
vi.mock('@azure/identity', () => {
  loaded.add('identity');
  return { DefaultAzureCredential: () => undefined };
});

describe('the entries of the Azure driver', () => {
  test('[bucket-t282] the main entry loads no SDK; the SDK comes from /sdk', async () => {
    const driver = await import('@leyyo/bucket-azure');
    assert.equal(typeof driver.BucketAzure.create, 'function');
    assert.equal('azure' in driver, false);
    assert.deepEqual([...loaded], []);
    const sdk = await import('@leyyo/bucket-azure/sdk');
    assert.equal(typeof sdk.azure.BlobServiceClient, 'function');
    assert.equal(typeof sdk.azureIdentity.DefaultAzureCredential, 'function');
    assert.deepEqual([...loaded].sort(), ['identity', 'storage-blob']);
  });
});
