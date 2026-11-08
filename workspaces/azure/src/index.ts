import './guard.ts';

export { BucketAzure, BucketAzureSetup, type BucketAzureNative } from './azure.ts';
export {
  BUCKET_AZURE_CONFIG,
  BucketAzureConfig,
  type BucketAzureConf,
  type BucketAzureOptions,
} from './config/azure.config.ts';
// The only Azure Blob Storage client and identity library of the process; applications import them from here.
export * as azure from '@azure/storage-blob';
export * as azureIdentity from '@azure/identity';
