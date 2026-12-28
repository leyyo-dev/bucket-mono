import { forkConfig, type ConfigClass } from '@leyyo/core';
import type { BucketOptions } from '@leyyo/bucket';
import type { DocumentMongodbOptions } from '@leyyo/document-mongodb';
import { BucketGridfsFields } from './gridfs-fields.dto.ts';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketGridfsConfig`, its token in `.configure(...)`. */
export const BUCKET_GRIDFS_CONFIG = FQN.of('BucketGridfsConfig');

/**
 * The options of a GridFS bucket: those of the MongoDB store of `@leyyo/document-mongodb` it runs
 * on (`url`, `database`, `username`, `password`; `scanLimit` is the store's and only counts when
 * the connection is shared) and those of a bucket. GridFS has no signed links, so there is no
 * `linkTtlSeconds`. The other options of the MongoDB client go to `.native(...)`.
 */
export interface BucketGridfsOptions
  extends DocumentMongodbOptions, Omit<BucketOptions, 'name' | 'linkTtlSeconds'> {
  /** The GridFS bucket: its files are in `<name>.files` and `<name>.chunks`, e.g. `fs`. */
  readonly name: string;
  /** The size of a chunk of a new object, 1 byte to 16 MB less the document's own fields; 255 KB when missing. */
  readonly chunkSizeBytes?: number | undefined;
  /**
   * The most file documents one `list` page reads, 100000 when missing, `0` for no limit. The keys
   * under a group are skipped on the server, so it only counts keys and their revisions; when it
   * runs out the page ends early with a cursor.
   */
  readonly maxListScan?: number | undefined;
}

/**
 * The config of a GridFS bucket, `BUCKET_GRIDFS_*`, read only when a bucket uses it
 * (`.configure(BUCKET_GRIDFS_CONFIG)`). It is a fork of `DocumentMongodbConfig` under its own
 * prefix (`dsr.5.2`) with the bucket's fields (`_NAME`, `_PREFIX`, `_SHOULD_CREATE`, `_EAGER`,
 * `_REQUEST_TIMEOUT_MS`, `_CHUNK_SIZE_BYTES`, `_MAX_LIST_SCAN`). A key that is not set falls back to
 * `DOCUMENT_MONGODB_*` (`dsr.5.6`), so one set of keys serves both and the connection is shared;
 * the secrets do not (`BUCKET_GRIDFS_URL` and `_PASSWORD` are set on their own). A bucket named
 * other than `main` reads `BUCKET_GRIDFS_<NAME>_*`, without fallback.
 */
export const BucketGridfsConfig: ConfigClass<BucketGridfsConfig> = forkConfig(
  BucketGridfsFields,
  BUCKET_GRIDFS_CONFIG,
  { prefix: 'BUCKET_GRIDFS', fallback: 'DOCUMENT_MONGODB', onDemand: true },
);

/** The values of `BucketGridfsConfig`. */
export type BucketGridfsConfig = BucketGridfsFields;
