import { forkConfig, type ConfigClass } from '@leyyo/core';
import type { BucketFsOptions } from '@leyyo/bucket-fs';
import type { LegacySftpOptions } from '@leyyo/legacy-sftp';
import { BucketSftpFields } from './sftp-fields.dto.ts';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketSftpConfig`, its token in `.configure(...)`. */
export const BUCKET_SFTP_CONFIG = FQN.of('BucketSftpConfig');

/**
 * The options of an SFTP bucket: those of the SFTP connection of `@leyyo/legacy-sftp` it runs on
 * and those of a file system bucket. `requireMount` of the file system driver does not apply: an
 * SFTP server tells no device, so a mount cannot be checked over it. The other options of ssh2's
 * `ConnectConfig` go to `.native(...)`.
 */
export interface BucketSftpOptions
  extends LegacySftpOptions, Omit<BucketFsOptions, 'name' | 'root' | 'requireMount'> {
  /** The folder of the bucket under the root. */
  readonly name: string;
  /**
   * The folder on the server that holds the buckets, relative to the login folder or absolute
   * (`leyyo-bucket`, `/data/files`); the root of the SFTP connection too. The driver never creates
   * it: it must exist, be a folder and be writable.
   */
  readonly root: string;
}

/**
 * The config of an SFTP bucket, `BUCKET_SFTP_*`, read only when a bucket uses it
 * (`.configure(BUCKET_SFTP_CONFIG)`). It is a fork of `LegacySftpConfig` under its own prefix
 * (`dsr.5.2`) with the bucket's fields (`_NAME`, `_PREFIX`, `_SHOULD_CREATE`, `_EAGER`, `_LINK_TTL_SECONDS`,
 * `_REQUEST_TIMEOUT_MS`, `_LINK_BASE_URL`, `_LINK_SECRET`, `_SWEEP_MAX_AGE_MS`, `_SWEEP_INTERVAL_MS`,
 * `_SWEEP_LIMIT`). A key that is not set falls back to
 * `LEGACY_SFTP_*` (`dsr.5.6`), so one set of keys serves both and the connection is shared; the
 * secrets do not (`BUCKET_SFTP_PASSWORD`, `_PRIVATE_KEY`, `_PASSPHRASE`, `_LINK_SECRET` are set
 * on their own). A bucket named other than `main` reads `BUCKET_SFTP_<NAME>_*`, without fallback.
 */
export const BucketSftpConfig: ConfigClass<BucketSftpConfig> = forkConfig(
  BucketSftpFields,
  BUCKET_SFTP_CONFIG,
  { prefix: 'BUCKET_SFTP', fallback: 'LEGACY_SFTP', onDemand: true },
);

/** The values of `BucketSftpConfig`. */
export type BucketSftpConfig = BucketSftpFields;
