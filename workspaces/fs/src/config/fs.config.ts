import { BucketCommonConfig, type BucketOptions } from '@leyyo/bucket';
import { Config, Field, Sealed, Secret } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketFsConfig`, its token in `.configure(...)`. */
export const BUCKET_FS_CONFIG = FQN.of('BucketFsConfig');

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

/**
 * The sweep of a file system bucket: what a write or a delete leaves behind when the process dies
 * or the file system fails in the middle (half-written files in `<root>/.leyyo-tmp`, data files no
 * metadata points to) is removed once it is older than `maxAgeMs`; at connect, then every
 * `intervalMs`, at most `limit` entries a run.
 */
export interface BucketFsSweepOptions {
  /** How old a leftover must be before it is removed; 24 hours (86400000) by default. */
  readonly maxAgeMs?: number | undefined;
  /** The time between two sweeps; 1 hour (3600000) by default, `0` for a sweep at connect only. */
  readonly intervalMs?: number | undefined;
  /** How many leftovers one sweep looks at, at most; 1000 by default. */
  readonly limit?: number | undefined;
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
  /** The sweep of leftovers: 24 hours old, every hour, 1000 a run by default. */
  readonly sweep?: BucketFsSweepOptions | undefined;
}

/** The link part of the config (`<PREFIX>_LINK_BASE_URL`, `_LINK_SECRET`). */
export class BucketFsLinkConfig implements BucketFsLinkOptions {
  /** The address of the application's route that serves the bucket; no links without it. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  baseUrl: string | undefined;
  /** The secret of the HMAC signature, at least 32 characters. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  secret: string | undefined;
}

/** The sweep part of the config (`<PREFIX>_SWEEP_MAX_AGE_MS`, `_SWEEP_INTERVAL_MS`, `_SWEEP_LIMIT`). */
export class BucketFsSweepConfig implements BucketFsSweepOptions {
  /** How old a leftover must be before it is removed; 86400000 (24 hours) when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxAgeMs: number | undefined;
  /** The time between two sweeps; 3600000 (1 hour) when missing, `0` for none after connect. */
  @Field('leyyo.core.Integer | undefined')
  intervalMs: number | undefined;
  /** How many leftovers one sweep looks at, at most; 1000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  limit: number | undefined;
}

/**
 * The config of a file system bucket, `BUCKET_FS_*` (`_NAME`, `_ROOT`, `_REQUIRE_MOUNT`,
 * `_LINK_BASE_URL`, `_LINK_SECRET`, `_SWEEP_MAX_AGE_MS`, `_SWEEP_INTERVAL_MS`, `_SWEEP_LIMIT` and those every bucket shares: `_PREFIX`, `_SHOULD_CREATE`,
 * `_LINK_TTL_SECONDS`, `_REQUEST_TIMEOUT_MS`), read only when a bucket uses it
 * (`.configure(BUCKET_FS_CONFIG)`).
 */
@Config(BUCKET_FS_CONFIG, { prefix: 'BUCKET_FS', onDemand: true })
export class BucketFsConfig extends BucketCommonConfig implements BucketFsOptions {
  /** The folder that holds the buckets; never created by the driver. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  root!: string;
  /** Whether the root must be a mount point; `false` when missing. */
  @Field('boolean | undefined')
  @Sealed()
  requireMount: boolean | undefined;
  /** Signed links. */
  @Field(BucketFsLinkConfig)
  link!: BucketFsLinkConfig;
  /** The sweep of leftovers. */
  @Field(BucketFsSweepConfig)
  sweep!: BucketFsSweepConfig;
}
