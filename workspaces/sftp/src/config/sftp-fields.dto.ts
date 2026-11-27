import { Field, Sealed } from '@leyyo/core';
import { BucketFsLinkConfig, BucketFsSweepConfig } from '@leyyo/bucket-fs';
import { LegacySftpConfig } from '@leyyo/legacy-sftp';
import type { BucketSftpOptions } from './sftp.config.ts';

/**
 * The fields of the config: those of `LegacySftpConfig` (`_HOST`, `_PORT`, `_USER`, `_PASSWORD`,
 * `_PRIVATE_KEY`, `_PASSPHRASE`, `_HOST_FINGERPRINT`, `_CONNECT_TIMEOUT_MS`, `_TIMEOUT_MS`,
 * `_ROOT`, here required) and those of a bucket. A subclass of a fork is not a config section of
 * its own, so the bucket's fields extend `LegacySftpConfig` here and this class is forked.
 */
export class BucketSftpFields extends LegacySftpConfig implements BucketSftpOptions {
  /**
   * The folder that holds the buckets on the server; never created by the driver. The field of
   * `LegacySftpConfig`, required here (no default: the initializer only satisfies TypeScript).
   */
  @Field('leyyo.core.PlainText') @Sealed() override root: string = undefined as unknown as string;
  /** The folder of the bucket under the root. */
  @Field('leyyo.core.PlainText') @Sealed() name!: string;
  /** A folder inside the bucket the connection works in. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() prefix: string | undefined;
  /** Whether the bucket is created at bootstrap when it does not exist; `false` when missing. */
  @Field('boolean | undefined') @Sealed() shouldCreate: boolean | undefined;
  /**
   * The connection opens at start; off when missing (it opens on its first call). `BUCKET_EAGER`
   * wins over it.
   */
  @Field('boolean | undefined') eager: boolean | undefined;
  /** How long a signed link stays valid when `signUrl` is given no time; 3600 when missing. */
  @Field('leyyo.core.Integer | undefined') linkTtlSeconds: number | undefined;
  /** How long one SFTP request may take; the checks of the root take 5 seconds when missing. */
  @Field('leyyo.core.Integer | undefined') requestTimeoutMs: number | undefined;
  /** Signed links, served by the application's route. */
  @Field(BucketFsLinkConfig) link!: BucketFsLinkConfig;
  /** The sweep of leftovers (`_SWEEP_MAX_AGE_MS`, `_SWEEP_INTERVAL_MS`, `_SWEEP_LIMIT`). */
  @Field(BucketFsSweepConfig) sweep!: BucketFsSweepConfig;
}
