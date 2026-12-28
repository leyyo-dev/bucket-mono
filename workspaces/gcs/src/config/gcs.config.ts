import { BucketCommonConfig, type BucketOptions } from '@leyyo/bucket';
import { Alias, Config, Field, Sealed } from '@leyyo/core';
import { gcpCredentials, type GcpCredentialsOptions } from '@leyyo/cloud-gcp';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketGcsConfig`, its token in `.configure(...)`. */
export const BUCKET_GCS_CONFIG = FQN.of('BucketGcsConfig');

/**
 * The options of a Google Cloud Storage bucket: the project and the credentials of
 * `@leyyo/cloud-gcp` (a credentials JSON, a service account to act as), and those of the bucket.
 * A login of `.native(...)` (`authClient`, `credentials`) wins over them; without either the
 * client takes Application Default Credentials (`GOOGLE_APPLICATION_CREDENTIALS`, workload
 * identity, the metadata server).
 */
export interface BucketGcsOptions extends BucketOptions, GcpCredentialsOptions {
  /** The bucket in the storage. */
  readonly name: string;
  /**
   * Another endpoint, e.g. an emulator's `http://localhost:4443`; Google's when missing. A value
   * without a scheme is an emulator's `host:port`, reached over `http://`.
   */
  readonly apiEndpoint?: string | undefined;
}

/**
 * The config of a Google Cloud Storage bucket, `BUCKET_GCS_*`, read only when a bucket uses it
 * (`.configure(BUCKET_GCS_CONFIG)`). The variables the Google libraries read themselves are
 * aliases: `GOOGLE_CLOUD_PROJECT` and `STORAGE_EMULATOR_HOST`. The credential fields come from
 * `@leyyo/cloud-gcp` (`BUCKET_GCS_PROJECT_ID` or `GOOGLE_CLOUD_PROJECT`, `_CREDENTIALS_JSON`,
 * `_IMPERSONATE_SERVICE_ACCOUNT`). A key file is not an option: `google-auth-library` deprecates
 * `keyFilename`, Application Default Credentials read the file of `GOOGLE_APPLICATION_CREDENTIALS`
 * themselves, and a bucket with a key of its own takes its content in `_CREDENTIALS_JSON`.
 */
@Config(BUCKET_GCS_CONFIG, { prefix: 'BUCKET_GCS', onDemand: true })
export class BucketGcsConfig
  extends gcpCredentials.fieldsOf(BucketCommonConfig)
  implements BucketGcsOptions
{
  /** `BUCKET_GCS_API_ENDPOINT`, else `STORAGE_EMULATOR_HOST`: another endpoint. */
  @Field('leyyo.core.PlainText | undefined')
  @Alias('STORAGE_EMULATOR_HOST')
  @Sealed()
  apiEndpoint: string | undefined;
}
