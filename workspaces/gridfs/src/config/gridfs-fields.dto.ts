import { Field, Sealed } from '@leyyo/core';
import { DocumentMongodbConfig } from '@leyyo/document-mongodb';
import type { BucketGridfsOptions } from './gridfs.config.ts';

/**
 * The fields of the config: those of `DocumentMongodbConfig` (`_URL`, `_DATABASE`, `_USERNAME`,
 * `_PASSWORD`, `_SCAN_LIMIT`) and those of a bucket. A subclass of a fork is not a config section
 * of its own, so the bucket's fields extend `DocumentMongodbConfig` here and this class is forked.
 */
export class BucketGridfsFields extends DocumentMongodbConfig implements BucketGridfsOptions {
  /** The GridFS bucket: its files are in `<name>.files` and `<name>.chunks`. */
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
   * The connection opens at start; off when missing (it opens on its first call). `BUCKET_EAGER`
   * wins over it.
   */
  @Field('boolean | undefined')
  override eager: boolean | undefined = undefined;
  /**
   * How long one request to MongoDB may take, or a stream may stall; 5 minutes when missing, `0`
   * for no limit.
   */
  @Field('leyyo.core.Integer | undefined')
  requestTimeoutMs: number | undefined;
  /**
   * How long the body of `get` may go unread (no bytes taken by its reader) before it fails and
   * gives back what holds it open; 60 seconds when missing, `0` for no limit.
   */
  @Field('leyyo.core.Integer | undefined')
  downloadIdleTimeoutMs: number | undefined;
  /** The size of a chunk of a new object; 255 KB (GridFS's) when missing. */
  @Field('leyyo.core.Integer | undefined')
  chunkSizeBytes: number | undefined;
  /** The most file documents one `list` page reads; 100000 when missing, `0` for no limit. */
  @Field('leyyo.core.Integer | undefined')
  maxListScan: number | undefined;
}
