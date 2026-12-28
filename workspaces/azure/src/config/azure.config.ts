import type { TokenCredential } from '@azure/identity';
import type { AnonymousCredential, StorageSharedKeyCredential } from '@azure/storage-blob';
import { BucketCommonConfig, type BucketOptions } from '@leyyo/bucket';
import { azureCredentials, type AzureCredentialsOptions } from '@leyyo/cloud-azure';
import { Config, Field, Sealed, Secret } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketAzureConfig`, its token in `.configure(...)`. */
export const BUCKET_AZURE_CONFIG = FQN.of('BucketAzureConfig');

/**
 * The options of an Azure Blob container, as its config carries them: a connection string, or the
 * blob endpoint of the account with a SAS or the Entra ID credentials of `@leyyo/cloud-azure`. A
 * credential object comes only from code (`BucketAzureOptions`).
 */
export interface BucketAzureConf extends BucketOptions, AzureCredentialsOptions {
  /** The container. */
  readonly name: string;
  /**
   * The connection string of the account (`DefaultEndpointsProtocol=...;AccountName=...;AccountKey=...`,
   * one with a SAS, or Azurite's `UseDevelopmentStorage=true`). It wins over `url`.
   */
  readonly connectionString?: string | undefined;
  /**
   * The blob endpoint of the account, `https://<account>.blob.core.windows.net`, instead of a
   * connection string: with a SAS in it, or with `credential`.
   */
  readonly url?: string | undefined;
}

/** The options of an Azure Blob container: those of the config and a credential object. */
export interface BucketAzureOptions extends BucketAzureConf {
  /**
   * The credential of `url`: the account key, a token credential of `@azure/identity` or
   * anonymous. Without it a `url` with a SAS is used as it is, any other `url` with the Entra ID
   * options of `@leyyo/cloud-azure` (`DefaultAzureCredential` without a source).
   */
  readonly credential?:
    StorageSharedKeyCredential | TokenCredential | AnonymousCredential | undefined;
}

/**
 * The config of an Azure Blob container, `BUCKET_AZURE_*`, read only when a bucket uses it
 * (`.configure(BUCKET_AZURE_CONFIG)`). The Azure library reads no environment variable of its own
 * and both fields are secrets, so there are no aliases. A credential object cannot come from the
 * environment: with the config, the bucket uses a connection string, a URL with a SAS, or a URL with
 * the Entra ID fields of `@leyyo/cloud-azure` (`_TENANT_ID`, `_CLIENT_ID`, `_CLIENT_SECRET`,
 * `_CLIENT_CERTIFICATE_PATH`, `_CLIENT_CERTIFICATE_PASSWORD`, `_FEDERATED_TOKEN_FILE`,
 * `_MANAGED_IDENTITY_CLIENT_ID`, `_AUTHORITY_HOST`; `DefaultAzureCredential` without a source).
 */
@Config(BUCKET_AZURE_CONFIG, { prefix: 'BUCKET_AZURE', onDemand: true })
export class BucketAzureConfig
  extends azureCredentials.fieldsOf(BucketCommonConfig)
  implements BucketAzureConf
{
  /** `BUCKET_AZURE_CONNECTION_STRING`: the connection string of the account. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  connectionString: string | undefined;
  /** `BUCKET_AZURE_URL`: the blob endpoint, instead of a connection string; it may hold a SAS. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  url: string | undefined;
}
