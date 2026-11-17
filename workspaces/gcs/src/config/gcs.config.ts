import { BucketCommonConfig, type BucketOptions } from '@leyyo/bucket';
import { Alias, Config, Field, Sealed } from '@leyyo/core';

/** The FQN of `BucketGcsConfig`, its token in `.configure(...)`. */
export const BUCKET_GCS_CONFIG = 'leyyo.bucket.gcs.BucketGcsConfig';

/**
 * The options of a Google Cloud Storage bucket. How to log in (`authClient`, `credentials`) and the
 * other options of the client go to `.native(...)`; without them the client takes Application
 * Default Credentials (`GOOGLE_APPLICATION_CREDENTIALS`, workload identity, the metadata server).
 */
export interface BucketGcsOptions extends BucketOptions {
  /** The bucket in the storage. */
  readonly name: string;
  /** The Google Cloud project; the one of the credentials when missing. */
  readonly projectId?: string | undefined;
  /**
   * Another endpoint, e.g. an emulator's `http://localhost:4443`; Google's when missing. A value
   * without a scheme is an emulator's `host:port`, reached over `http://`.
   */
  readonly apiEndpoint?: string | undefined;
}

/**
 * The config of a Google Cloud Storage bucket, `BUCKET_GCS_*`, read only when a bucket uses it
 * (`.configure(BUCKET_GCS_CONFIG)`). The variables the Google libraries read themselves are
 * aliases: `GOOGLE_CLOUD_PROJECT` and `STORAGE_EMULATOR_HOST`. The credentials file of
 * `GOOGLE_APPLICATION_CREDENTIALS` is not an option: the library deprecates `keyFilename`, and
 * Application Default Credentials read that file themselves.
 */
@Config(BUCKET_GCS_CONFIG, { prefix: 'BUCKET_GCS', onDemand: true })
export class BucketGcsConfig extends BucketCommonConfig implements BucketGcsOptions {
  /** `BUCKET_GCS_PROJECT_ID`, else `GOOGLE_CLOUD_PROJECT`: the Google Cloud project. */
  @Field('leyyo.core.PlainText | undefined') @Alias('GOOGLE_CLOUD_PROJECT') @Sealed() projectId:
    string | undefined;
  /** `BUCKET_GCS_API_ENDPOINT`, else `STORAGE_EMULATOR_HOST`: another endpoint. */
  @Field('leyyo.core.PlainText | undefined') @Alias('STORAGE_EMULATOR_HOST') @Sealed() apiEndpoint:
    string | undefined;
}
