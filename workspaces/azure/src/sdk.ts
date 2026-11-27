/**
 * The Azure libraries the driver uses, for applications that need them:
 * `import { azure, azureIdentity } from '@leyyo/bucket-azure/sdk'`. Kept out of the main entry, so
 * importing the driver loads no SDK; the driver loads it when its bucket opens. The only Azure Blob
 * Storage client and identity library of the process.
 */
export * as azure from '@azure/storage-blob';
export * as azureIdentity from '@azure/identity';
