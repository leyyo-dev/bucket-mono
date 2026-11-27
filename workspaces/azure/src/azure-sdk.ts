import type * as StorageBlob from '@azure/storage-blob';

/**
 * The Azure Blob Storage library, loaded on its first use (when a bucket opens): an application
 * whose bucket never opens never loads it.
 */
interface AzureSdk {
  /** `@azure/storage-blob`. */
  blob(): Promise<typeof StorageBlob>;
}

class AzureSdkImpl implements AzureSdk {
  private _blob: Promise<typeof StorageBlob> | undefined;

  blob(): Promise<typeof StorageBlob> {
    this._blob ??= import('@azure/storage-blob');
    return this._blob;
  }
}

/** The Azure Blob Storage library, loaded on its first use. */
export const azureSdk: AzureSdk = new AzureSdkImpl();
