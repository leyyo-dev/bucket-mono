import './guard.ts';

export { AzureBucket, AzureSetup, type AzureBlobOptions, type AzureSetupOptions } from './azure.ts';
// The only Azure Blob Storage client and identity library of the process; applications import them from here.
export * as azure from '@azure/storage-blob';
export * as azureIdentity from '@azure/identity';
