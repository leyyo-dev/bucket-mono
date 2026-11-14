import { BucketCommonConfig, type BucketOptions } from '@leyyo/bucket';
import { Config, Field, Sealed, Secret } from '@leyyo/core';

/** The FQN of `BucketFsConfig`, its token in `.configure(...)`. */
export const BUCKET_FS_CONFIG = 'leyyo.bucket.fs.BucketFsConfig';

/** Where the links of a file system bucket point and how they are signed. */
export interface BucketFsLinkOptions {
  /**
   * The address of the application's route that serves the bucket, e.g.
   * `https://files.example.com/avatars`; the key follows it as the path. Without it the bucket
   * has no links.
   */
  readonly baseUrl?: string | undefined;
  /**
   * The secret of the HMAC signature, at least 32 characters; the same on every pod. Required
   * with `baseUrl`.
   */
  readonly secret?: string | undefined;
}

/** The options of a file system bucket. */
export interface BucketFsOptions extends BucketOptions {
  /** The folder of the bucket under the root. */
  readonly name: string;
  /**
   * The folder that holds the buckets, a path the platform mounts (a Kubernetes volume, an NFS or
   * SMB mount, a local disk). The driver never creates it: it must exist and be writable.
   */
  readonly root: string;
  /**
   * Whether the root must be a mount point (its device differs from its parent's), so a missing
   * mount fails the start instead of filling the disk under it; `false` by default.
   */
  readonly requireMount?: boolean | undefined;
  /** Signed links, served by the application's route; without them `signUrl` is refused. */
  readonly link?: BucketFsLinkOptions | undefined;
}

/** The link part of the config (`<PREFIX>_LINK_BASE_URL`, `_LINK_SECRET`). */
export class BucketFsLinkConfig implements BucketFsLinkOptions {
  /** The address of the application's route that serves the bucket; no links without it. */
  @Field('text | undefined') @Sealed() baseUrl: string | undefined;
  /** The secret of the HMAC signature, at least 32 characters. */
  @Field('text | undefined') @Secret() @Sealed() secret: string | undefined;
}

/**
 * The config of a file system bucket, `BUCKET_FS_*` (`_NAME`, `_ROOT`, `_REQUIRE_MOUNT`,
 * `_LINK_BASE_URL`, `_LINK_SECRET` and those every bucket shares: `_PREFIX`, `_SHOULD_CREATE`,
 * `_LINK_TTL_SECONDS`, `_REQUEST_TIMEOUT_MS`), read only when a bucket uses it
 * (`.configure(BUCKET_FS_CONFIG)`).
 */
@Config(BUCKET_FS_CONFIG, { prefix: 'BUCKET_FS', onDemand: true })
export class BucketFsConfig extends BucketCommonConfig implements BucketFsOptions {
  /** The folder that holds the buckets; never created by the driver. */
  @Field('text') @Sealed() root!: string;
  /** Whether the root must be a mount point; `false` when missing. */
  @Field('boolean | undefined') @Sealed() requireMount: boolean | undefined;
  /** Signed links. */
  @Field(BucketFsLinkConfig) link!: BucketFsLinkConfig;
}
