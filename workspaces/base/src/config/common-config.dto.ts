import { Field, Sealed, TransportInsecureConfig } from '@leyyo/core';
import type { BucketOptions } from '../base.ts';

/**
 * The fields every driver's config shares, `<PREFIX>_NAME`, `_PREFIX`, `_SHOULD_CREATE`, `_EAGER`,
 * `_LINK_TTL_SECONDS`, `_REQUEST_TIMEOUT_MS`, `_DOWNLOAD_IDLE_TIMEOUT_MS`, `_INSECURE_REASON`. A driver's config class
 * extends it under its own `@Config`.
 */
export class BucketCommonConfig implements BucketOptions {
  /** The bucket in the storage (an Azure container, a folder of the file system driver). */
  @Field('leyyo.core.PlainText')
  @Sealed()
  name!: string;
  /** A folder inside the bucket the connection works in. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  prefix: string | undefined;
  /** Whether the bucket is created at bootstrap when it does not exist; `false` when missing. */
  @Field('boolean | undefined')
  @Sealed()
  shouldCreate: boolean | undefined;
  /**
   * `<PREFIX>_EAGER`: the connection opens at start; off when missing (it opens on its first call).
   * `BUCKET_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** How long a signed link stays valid when `signUrl` is given no time; 3600 when missing. */
  @Field('leyyo.core.Integer | undefined')
  linkTtlSeconds: number | undefined;
  /**
   * How long one request to the storage may take, or a stream may stall; 5 minutes when missing (5
   * seconds for the file system and SFTP drivers), `0` for no limit.
   */
  @Field('leyyo.core.Integer | undefined')
  requestTimeoutMs: number | undefined;
  /**
   * How long the body of `get` may go unread (no bytes taken by its reader) before it fails and
   * gives back what holds it open; 60 seconds when missing, `0` for no limit.
   */
  @Field('leyyo.core.Integer | undefined')
  downloadIdleTimeoutMs: number | undefined;
  /** `<PREFIX>_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  insecure!: TransportInsecureConfig;
}
