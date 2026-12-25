import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketBase,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketRangeError,
  BucketReportedError,
  BucketSetup,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
  bucketPager,
  type BucketErrorClass,
  type BucketHook,
  type BucketListItem,
  type BucketListRequest,
  type BucketListResult,
  type BucketRead,
  type BucketObjectInfo,
  type BucketRange,
  type BucketSettings,
  type BucketWrite,
} from '@leyyo/bucket';
import { documents } from '@leyyo/document';
import { DocumentMongodb, type DocumentMongodbOptions } from '@leyyo/document-mongodb';
import { mongodb } from '@leyyo/document-mongodb/sdk';
import { BucketGridfsConfig, type BucketGridfsOptions } from './config/gridfs.config.ts';

/** The library's own options of `.native(...)`: the options of the MongoDB client (`MongoClientOptions`). */
export type BucketGridfsNative = mongodb.MongoClientOptions;

/** The native client of a GridFS bucket: the bucket of the driver and its two collections. */
export interface BucketGridfsClient {
  /** The `GridFSBucket` of the driver, for what Leyyo does not offer. */
  readonly gridfs: mongodb.GridFSBucket;
  /** The database of the bucket. */
  readonly db: mongodb.Db;
  /** `<name>.files`: one document per object (and per revision while one is replaced). */
  readonly files: mongodb.Collection<mongodb.GridFSFile>;
  /** `<name>.chunks`: the content, in chunks. */
  readonly chunks: mongodb.Collection<mongodb.GridFSChunk>;
}

/** What `sweep` of a GridFS bucket takes; every field is optional. */
export interface BucketGridfsSweepOptions {
  /**
   * How old chunks without a file document must be before they are removed, by the time in
   * their file id; 24 hours (86400000) by default. An upload under way is younger.
   */
  readonly maxAgeMs?: number;
  /** How many orphan files one sweep removes the chunks of, at most; 1000 by default. */
  readonly limit?: number;
}

/** What one `sweep` of a GridFS bucket removed. */
export interface BucketGridfsSweepResult {
  /** The file ids whose chunks were removed: uploads that were killed before their end. */
  readonly orphanFiles: number;
  /** The chunks removed. */
  readonly chunks: number;
  /** Whether the sweep stopped at `limit` with more left for the next one. */
  readonly hasMore: boolean;
}

/** The setup of `BucketGridfs`: `.configure(...)`, `.native(...)` with the client options, `.attach()`. */
export class BucketGridfsSetup extends BucketSetup<
  BucketGridfs,
  BucketGridfsOptions,
  BucketGridfsOptions,
  BucketGridfsNative
> {}

/** What the driver keeps in the `metadata` of a file document. */
interface FileMetadata {
  readonly contentType?: string;
  readonly contentDisposition?: string;
  readonly cacheControl?: string;
  readonly user?: Readonly<Record<string, unknown>>;
}

/** Codes of a MongoDB server error. */
const SERVER_CODES: Readonly<Record<number, BucketErrorClass>> = {
  // Unauthorized, AuthenticationFailed
  13: BucketAuthenticationError,
  18: BucketAuthenticationError,
  // MaxTimeMSExpired
  50: BucketTimeoutError,
  // DuplicateKey
  11000: BucketConflictError,
};

/** Errors of the driver when the server cannot be reached or the client is closed. */
const UNAVAILABLE: readonly (abstract new (...args: never[]) => Error)[] = [
  mongodb.MongoNetworkError,
  mongodb.MongoServerSelectionError,
  mongodb.MongoTopologyClosedError,
  mongodb.MongoServerClosedError,
  mongodb.MongoClientClosedError,
  mongodb.MongoNotConnectedError,
];

/**
 * The name of the driver's error for a call that waited too long for a pooled connection; the
 * driver does not export its class.
 */
const WAIT_QUEUE_TIMEOUT = 'MongoWaitQueueTimeoutError';

/** The newest revision first. */
const NEWEST = { uploadDate: -1, _id: -1 } as const;
/** How many keys one delete query takes. */
const DELETE_BATCH = 1000;
/** The most file documents one `list` page reads without `maxListScan`. */
const DEFAULT_MAX_LIST_SCAN = 100_000;

/** The age of the orphan chunks `sweep` removes by default: 24 hours, as `BucketFs`. */
const DEFAULT_SWEEP_AGE_MS = 24 * 60 * 60 * 1000;

/** How many orphan files one `sweep` takes by default. */
const DEFAULT_SWEEP_LIMIT = 1000;

/**
 * A bucket in MongoDB through GridFS (`GridFSBucket` of the driver), over a store of
 * `@leyyo/document-mongodb`: `BucketGridfs.create().configure(BUCKET_GRIDFS_CONFIG).attach()` reads
 * `BUCKET_GRIDFS_*` (falling back to `DOCUMENT_MONGODB_*`), `.configure({ url, database, name })`
 * takes the options. Meant for small installations that already run MongoDB, not as the main
 * store.
 *
 * An object is a GridFS file whose `filename` is its full key; its media type, headers and
 * metadata are in the file's `metadata`, its entity tag is the id of the file. A write uploads a
 * new revision and then deletes the older ones, so a reader sees the old object or the new one,
 * never a part. GridFS has no signed links (`hasLinks` is `false`) and no conditional write:
 * `canOverwrite: false` checks the key before and after the write, so two writes at the same
 * moment may both win.
 *
 * At bootstrap it shares an attached `DocumentMongodb` with the same connection parameters (its
 * options and `.native(...)`, `dsr.5.5`), or opens one of its own with the code of
 * `@leyyo/document-mongodb`, outside the document pool; it closes only its own.
 */
export class BucketGridfs extends BucketBase<BucketGridfsClient, BucketGridfsOptions> {
  private _store: DocumentMongodb | undefined;
  private _isOwned = false;

  /** The setup of a GridFS bucket. */
  static create(name?: string): BucketGridfsSetup {
    return new BucketGridfsSetup(
      name,
      (settings, n, library, hooks) => new BucketGridfs(n, settings, library, hooks),
      BucketGridfsConfig,
    );
  }

  protected constructor(
    name: string,
    settings: BucketSettings<BucketGridfsOptions, BucketGridfsOptions>,
    library: BucketGridfsNative | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super('gridfs', name, settings, library, hooks);
  }

  /**
   * Removes the chunks of uploads that never ended: GridFS writes the file document only after the
   * last chunk, so a process killed while uploading (or between the two deletes of a revision)
   * leaves chunks no file points to. Only chunks whose file id is older than `maxAgeMs` are taken,
   * so an upload under way is never touched; at most `limit` file ids a run. The chunks
   * collection is the GridFS bucket's (`name`), shared by every connection on it whatever its
   * prefix. The bucket never runs it on its own: call it from a scheduled job.
   * @throws {DeveloperError} `leyyo.bucket.not-open` before `connect`,
   * `leyyo.bucket.invalid-sweep` for an age or a limit that is not a whole number above 0, and the
   * error classes of the package when MongoDB fails.
   */
  async sweep(options: BucketGridfsSweepOptions = {}): Promise<BucketGridfsSweepResult> {
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_SWEEP_AGE_MS;
    const limit = options.limit ?? DEFAULT_SWEEP_LIMIT;
    const wrong = !(Number.isSafeInteger(maxAgeMs) && maxAgeMs > 0)
      ? 'maxAgeMs'
      : !(Number.isSafeInteger(limit) && limit > 0)
        ? 'limit'
        : undefined;
    if (wrong !== undefined) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-sweep',
        'A sweep option of a GridFS bucket is wrong',
        {
          connection: this.name,
          driver: this.tech,
          field: wrong,
          given: options[wrong],
          hint: 'The sweep removes the chunks of uploads that never ended; its age and its limit are whole numbers above 0.',
          fix: `Call sweep() of the "${this.name}" bucket with maxAgeMs and limit above 0, or leave them out for 24 hours and 1000.`,
        },
      );
    }
    const native = this.native;
    try {
      return await this._sweep(native, maxAgeMs, limit);
    } catch (e) {
      throw this.mapError(e, 'sweep');
    }
  }

  /** GridFS has no signed links: downloads and uploads go through the application. */
  override get hasLinks(): boolean {
    return false;
  }

  /**
   * The MongoDB store the bucket runs on: an attached `DocumentMongodb` it shares, or its own.
   * @throws {DeveloperError} `leyyo.bucket.not-open` before `connect`.
   */
  get store(): DocumentMongodb {
    const store = this._store;
    if (store === undefined || !this.isConnected) {
      throw new DeveloperError(
        'leyyo.bucket.not-open',
        'The MongoDB store exists once the bucket is open',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The bucket opens or shares its MongoDB store at bootstrap; before that there is none.',
          fix: `Read .store of the "${this.name}" bucket after bootstrap (in a method that runs after start, not in a constructor or a field initializer), or check .isConnected first.`,
        },
      );
    }
    return store;
  }

  /**
   * Shares an attached `DocumentMongodb` with the same connection parameters, or builds one of its
   * own, connects it (nothing when it is open) and makes the GridFS bucket on its database.
   * @throws {DeveloperError} `leyyo.bucket.ambiguous-share` when several attached stores match,
   * `leyyo.bucket.invalid-max-list-scan` when `maxListScan` is negative or not an integer.
   */
  protected async open(): Promise<BucketGridfsClient> {
    this._checkMaxListScan();
    const library = this.$leyyo.library as BucketGridfsNative | undefined;
    const setup = DocumentMongodb.create(this.name).configure(this._storeOptionsOf());
    const own = (library === undefined ? setup : setup.native(library)).$leyyo.build();
    const attached = documents
      .list()
      .filter((s): s is DocumentMongodb => s instanceof DocumentMongodb);
    const shared = this.shareOf(own, attached, 'document');
    const store = shared ?? own;
    try {
      // A shared store may not be open yet when this host starts first; opening it again is
      // nothing, and its own host closes it.
      await store.connect();
    } catch (e) {
      throw this._fromStore(e);
    }
    this._store = store;
    this._isOwned = shared === undefined;
    const { name, chunkSizeBytes } = this.options;
    const db = store.connected.db;
    // No timeoutMS on the GridFS bucket: it would limit a whole upload or download stream, so a
    // transfer longer than requestTimeoutMs would fail; the calls around the streams carry it, and
    // the streams fail only where MongoDB stalls (idleRead, idleWrite).
    return {
      gridfs: new mongodb.GridFSBucket(db, {
        bucketName: name,
        ...(chunkSizeBytes === undefined ? {} : { chunkSizeBytes }),
      }),
      db,
      files: db.collection<mongodb.GridFSFile>(`${name}.files`),
      chunks: db.collection<mongodb.GridFSChunk>(`${name}.chunks`),
    };
  }

  /** Closes the store when it is the bucket's own; a shared one stays its host's. */
  protected async shut(): Promise<void> {
    const store = this._store;
    this._store = undefined;
    if (store !== undefined && this._isOwned) {
      await store.close();
    }
  }

  /** The bucket exists when its `<name>.files` collection does. */
  protected async checkBucket(native: BucketGridfsClient): Promise<void> {
    if (!(await this._hasCollection(native, native.files.collectionName))) {
      throw new BucketReportedError(BucketNotFoundError);
    }
  }

  /** Creates the two collections and the indexes GridFS reads with. */
  protected async createBucket(native: BucketGridfsClient): Promise<void> {
    for (const collection of [native.files, native.chunks]) {
      if (!(await this._hasCollection(native, collection.collectionName))) {
        try {
          await native.db.createCollection(collection.collectionName, this._timeoutOf());
        } catch (e) {
          // NamespaceExists: another instance created it at the same moment.
          if (!(e instanceof mongodb.MongoServerError) || e.code !== 48) {
            throw e;
          }
        }
      }
    }
    await native.files.createIndex({ filename: 1, uploadDate: 1 }, {}, this._timeoutOf());
    await native.chunks.createIndex({ files_id: 1, n: 1 }, { unique: true }, this._timeoutOf());
  }

  protected async writeObject(
    native: BucketGridfsClient,
    key: string,
    write: BucketWrite,
  ): Promise<string> {
    if (!write.canOverwrite && (await this._newestOf(native, key)) !== undefined) {
      throw new BucketReportedError(BucketConflictError);
    }
    const metadata: FileMetadata = {
      contentType: write.contentType,
      ...(write.contentDisposition === undefined
        ? {}
        : { contentDisposition: write.contentDisposition }),
      ...(write.cacheControl === undefined ? {} : { cacheControl: write.cacheControl }),
      user: { ...write.metadata },
    };
    const body = write.body instanceof Uint8Array ? ReadableStream.from([write.body]) : write.body;
    return this._upload(native, key, metadata, body, write.canOverwrite, write.signal);
  }

  protected async readObject(
    native: BucketGridfsClient,
    key: string,
    range?: BucketRange,
  ): Promise<BucketRead> {
    const file = await this._newestOf(native, key);
    if (file === undefined) {
      throw new BucketReportedError(BucketObjectNotFoundError);
    }
    if (range !== undefined && range.start >= file.length) {
      throw new BucketReportedError(BucketRangeError);
    }
    // GridFS takes the end after the last byte, at most the length; it needs the end with a start.
    const body = native.gridfs.openDownloadStream(file._id, {
      ...(range === undefined
        ? {}
        : { start: range.start, end: Math.min((range.end ?? file.length) + 1, file.length) }),
    });
    return {
      info: this._infoOf(file),
      body: this.idleRead(this._webOf(body), this.requestTimeoutOf()),
    };
  }

  protected async statObject(
    native: BucketGridfsClient,
    key: string,
  ): Promise<BucketObjectInfo | undefined> {
    const file = await this._newestOf(native, key);
    return file === undefined ? undefined : this._infoOf(file);
  }

  /**
   * A page in key order: the file documents of the prefix by `filename`, the newest revision of
   * each, grouped under the delimiter. The cursor is the last key or group of the page, as with
   * `bucketPager`, so a group is never split between pages. A group is never read through: once it
   * is on the page, the next query starts past every key under it. At most `maxListScan` file
   * documents are read for a page; when they run out, the page ends early at its last complete
   * entry, with a cursor.
   * @throws {BucketStorageError} when one key alone has more than `maxListScan` revisions.
   */
  protected async listObjects(
    native: BucketGridfsClient,
    request: BucketListRequest,
  ): Promise<BucketListResult> {
    const after = bucketPager.afterOf(request);
    const maxScan = this._maxListScanOf();
    let bound: Readonly<{ $gt: string } | { $gte: string }> | undefined;
    if (after !== undefined) {
      const past = bucketPager.groupOf(after, request) === after ? this._pastOf(after) : undefined;
      bound = past === undefined ? { $gt: after } : { $gte: past };
    }
    const entries: { token: string; item?: BucketListItem }[] = [];
    let isMore = false;
    let scanned = 0;
    // The token of the document that ran past `maxScan`, when the scan stopped there.
    let cutAt: string | undefined;
    const ofPrefix =
      request.prefix === '' ? undefined : { $regex: `^${this._escape(request.prefix)}` };
    for (;;) {
      const cursor = native.files.find(
        // Without a condition no `filename` at all: MongoDB reads `{}` as "equals an empty object".
        ofPrefix === undefined && bound === undefined
          ? {}
          : { filename: { ...ofPrefix, ...bound } },
        {
          sort: { filename: 1, uploadDate: 1, _id: 1 },
          projection: { _id: 1, filename: 1, length: 1, uploadDate: 1 },
          ...this._timeoutOf(),
        },
      );
      let restart: string | undefined;
      try {
        for await (const file of cursor) {
          const last = entries.at(-1);
          const group = bucketPager.groupOf(file.filename, request);
          const token = group ?? file.filename;
          scanned += 1;
          if (maxScan > 0 && scanned > maxScan) {
            cutAt = token;
            break;
          }
          if (after !== undefined && token <= after) {
            continue;
          }
          if (last?.token === token) {
            // A later revision of the same key, or another key of the same group.
            if (last.item !== undefined) {
              last.item = this._itemOf(file);
            }
            continue;
          }
          if (entries.length === request.limit) {
            isMore = true;
            break;
          }
          entries.push(group === undefined ? { token, item: this._itemOf(file) } : { token });
          restart = group === undefined ? undefined : this._pastOf(group);
          if (restart !== undefined) {
            // The rest of the group is never read: the next query starts past it.
            break;
          }
        }
      } finally {
        await cursor.close();
      }
      if (restart === undefined || isMore || cutAt !== undefined) {
        break;
      }
      bound = { $gte: restart };
    }
    if (cutAt !== undefined) {
      // A key whose revisions were still being read may have a newer one; it waits for the next page.
      if (entries.at(-1)?.token === cutAt && entries.at(-1)?.item !== undefined) {
        entries.pop();
      }
      if (entries.length === 0) {
        throw new BucketStorageError({
          connection: this.name,
          driver: this.tech,
          op: 'list',
          key: cutAt,
          maxListScan: maxScan,
        });
      }
      isMore = true;
    }
    const last = entries.at(-1);
    return {
      items: entries.flatMap((e) => (e.item === undefined ? [] : [e.item])),
      prefixes: entries.flatMap((e) => (e.item === undefined ? [e.token] : [])),
      ...(isMore && last !== undefined
        ? { cursor: Buffer.from(last.token).toString('base64url') }
        : {}),
    };
  }

  /** GridFS has no copy on the server: the content is read and written again. */
  protected async copyObject(
    native: BucketGridfsClient,
    from: string,
    to: string,
    canOverwrite: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    const source = await this._newestOf(native, from);
    if (source === undefined) {
      throw new BucketReportedError(BucketObjectNotFoundError);
    }
    if (!canOverwrite && (await this._newestOf(native, to)) !== undefined) {
      throw new BucketReportedError(BucketConflictError);
    }
    const download = native.gridfs.openDownloadStream(source._id);
    const body = this.idleRead(this._webOf(download), this.requestTimeoutOf());
    try {
      return await this._upload(native, to, source.metadata ?? {}, body, canOverwrite, signal);
    } catch (e) {
      // A failed upload leaves the download where it stopped: its cursor is closed now.
      download.destroy();
      throw e;
    }
  }

  /** Deletes every revision of the keys: the file documents first, then their chunks. */
  protected async deleteObjects(
    native: BucketGridfsClient,
    keys: readonly string[],
  ): Promise<void> {
    for (let index = 0; index < keys.length; index += DELETE_BATCH) {
      const batch = keys.slice(index, index + DELETE_BATCH);
      const ids = (
        await native.files
          .find({ filename: { $in: batch } }, { projection: { _id: 1 }, ...this._timeoutOf() })
          .toArray()
      ).map((f) => f._id);
      await this._deleteRevisions(native, ids);
    }
  }

  /**
   * Never called: `hasLinks` is `false`, so the base refuses `signUrl` before.
   * @throws {DeveloperError} `leyyo.bucket.no-links`.
   */
  protected signLink(): Promise<string> {
    return Promise.reject(
      new DeveloperError('leyyo.bucket.no-links', 'This bucket cannot sign links', {
        connection: this.name,
        driver: this.tech,
        hint: 'GridFS keeps objects in MongoDB, which has no signed links.',
        fix: 'Serve the object through the application (bucket.get(...)), or use a driver of an object storage.',
      }),
    );
  }

  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    // The limit of one call (`timeoutMS`), of a socket that stopped answering (`socketTimeoutMS`,
    // a network error by class) or of the wait for a pooled connection: a busy moment, never a
    // reason to mark the connection down.
    if (
      e instanceof mongodb.MongoOperationTimeoutError ||
      e instanceof mongodb.MongoNetworkTimeoutError ||
      (e instanceof Error && e.name === WAIT_QUEUE_TIMEOUT)
    ) {
      return BucketTimeoutError;
    }
    if (e instanceof mongodb.MongoServerError) {
      return SERVER_CODES[Number(e.code)];
    }
    if (UNAVAILABLE.some((cls) => e instanceof cls)) {
      return BucketUnavailableError;
    }
    // GridFS's FileNotFound: the file was deleted after it was found.
    if (e instanceof mongodb.MongoRuntimeError && e.code === 'ENOENT') {
      return BucketObjectNotFoundError;
    }
    return undefined;
  }

  /**
   * Uploads a new revision of a key and settles it with the others: with `canOverwrite` the older
   * revisions are deleted (a newer one, written at the same moment, deletes this one); without it
   * the write is undone when an older revision exists. The caller's `signal` destroys the upload
   * stream (GridFS takes no signal of its own); its chunks are then aborted as after a failure.
   */
  private async _upload(
    native: BucketGridfsClient,
    key: string,
    metadata: FileMetadata,
    body: ReadableStream<Uint8Array>,
    canOverwrite: boolean,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const upload = native.gridfs.openUploadStream(key, { metadata });
    try {
      await this.idleWrite(body, this.requestTimeoutOf(), (guarded) =>
        pipeline(Readable.fromWeb(guarded), upload, signal === undefined ? {} : { signal }),
      );
    } catch (e) {
      // The chunks written so far; the file document is written only at the end. After a stall
      // the server may not answer the abort either, so it is not waited for then.
      const aborting = upload.abort().catch(() => undefined);
      if (!(e instanceof BucketReportedError && e.kind === BucketTimeoutError)) {
        await aborting;
      }
      throw e;
    }
    const id = upload.id;
    const revisions = await native.files
      .find({ filename: key }, { projection: { _id: 1, uploadDate: 1 }, ...this._timeoutOf() })
      .toArray();
    const own = revisions.find((r) => r._id.equals(id));
    const older = revisions.filter((r) => own !== undefined && this._isOlder(r, own));
    if (!canOverwrite && older.length > 0) {
      await this._deleteRevisions(native, [id]);
      throw new BucketReportedError(BucketConflictError);
    }
    await this._deleteRevisions(
      native,
      older.map((r) => r._id),
    );
    return id.toHexString();
  }

  /** Deletes revisions by their ids: the file documents first, then their chunks. */
  private async _deleteRevisions(
    native: BucketGridfsClient,
    ids: readonly mongodb.ObjectId[],
  ): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await native.files.deleteMany({ _id: { $in: [...ids] } }, this._timeoutOf());
    await native.chunks.deleteMany({ files_id: { $in: [...ids] } }, this._timeoutOf());
  }

  /**
   * The work of `sweep`: the file ids of the chunks older than the age (the time is in the id),
   * one per file through the `files_id, n` index, without a file document; their chunks go.
   */
  private async _sweep(
    native: BucketGridfsClient,
    maxAgeMs: number,
    limit: number,
  ): Promise<BucketGridfsSweepResult> {
    const before = mongodb.ObjectId.createFromTime(Math.floor((Date.now() - maxAgeMs) / 1000));
    const orphans = await native.chunks
      .aggregate<{ _id: mongodb.ObjectId }>(
        [
          // Only ObjectIds compare with an ObjectId: an id of another type is never taken.
          { $match: { files_id: { $lt: before } } },
          { $sort: { files_id: 1, n: 1 } },
          { $group: { _id: '$files_id' } },
          {
            $lookup: {
              from: native.files.collectionName,
              localField: '_id',
              foreignField: '_id',
              as: 'file',
            },
          },
          { $match: { file: { $size: 0 } } },
          { $limit: limit + 1 },
          { $project: { _id: 1 } },
        ],
        this._timeoutOf(),
      )
      .toArray();
    const ids = orphans.slice(0, limit).map((o) => o._id);
    if (ids.length === 0) {
      return { orphanFiles: 0, chunks: 0, hasMore: false };
    }
    const removed = await native.chunks.deleteMany({ files_id: { $in: ids } }, this._timeoutOf());
    return {
      orphanFiles: ids.length,
      chunks: removed.deletedCount,
      hasMore: orphans.length > limit,
    };
  }

  /** Whether a revision was written before another: by its upload time, then by its id. */
  private _isOlder(
    a: Pick<mongodb.GridFSFile, '_id' | 'uploadDate'>,
    b: Pick<mongodb.GridFSFile, '_id' | 'uploadDate'>,
  ): boolean {
    const diff = a.uploadDate.getTime() - b.uploadDate.getTime();
    return diff === 0 ? a._id.toHexString() < b._id.toHexString() : diff < 0;
  }

  /** The newest revision of a key, or `undefined`. */
  private async _newestOf(
    native: BucketGridfsClient,
    key: string,
  ): Promise<mongodb.GridFSFile | undefined> {
    const file = await native.files.findOne(
      { filename: key },
      { sort: NEWEST, ...this._timeoutOf() },
    );
    return file ?? undefined;
  }

  /** Whether the database has a collection of the name. */
  private async _hasCollection(native: BucketGridfsClient, name: string): Promise<boolean> {
    const found = await native.db
      .listCollections({ name }, { nameOnly: true, ...this._timeoutOf() })
      .toArray();
    return found.length > 0;
  }

  /** A download of MongoDB as the web stream the base guards. */
  private _webOf(stream: Readable): ReadableStream<Uint8Array> {
    return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  }

  /** What the storage knows of an object, from its file document. */
  private _infoOf(file: mongodb.GridFSFile): BucketObjectInfo {
    const metadata = (file.metadata ?? {}) as FileMetadata;
    return {
      ...this._itemOf(file),
      contentType: metadata.contentType ?? 'application/octet-stream',
      ...(metadata.contentDisposition === undefined
        ? {}
        : { contentDisposition: metadata.contentDisposition }),
      ...(metadata.cacheControl === undefined ? {} : { cacheControl: metadata.cacheControl }),
      metadata: Object.fromEntries(
        Object.entries(metadata.user ?? {}).flatMap(([k, v]) =>
          typeof v === 'string' ? [[k, v]] : [],
        ),
      ),
    };
  }

  /** An object in a list, from its file document. */
  private _itemOf(file: mongodb.GridFSFile): BucketListItem {
    return {
      key: file.filename,
      size: file.length,
      etag: file._id.toHexString(),
      lastModified: file.uploadDate,
    };
  }

  /** A text as a regular expression that matches only itself. */
  private _escape(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** The most file documents one `list` page reads: `maxListScan`, 100000 by default, `0` for none. */
  private _maxListScanOf(): number {
    return this.options.maxListScan ?? DEFAULT_MAX_LIST_SCAN;
  }

  /**
   * Refuses a `maxListScan` that is negative or not an integer when the bucket opens, so a wrong
   * setting stops the start instead of turning the bound off.
   * @throws {DeveloperError} `leyyo.bucket.invalid-max-list-scan`.
   */
  private _checkMaxListScan(): void {
    const given = this.options.maxListScan;
    if (given !== undefined && (!Number.isSafeInteger(given) || given < 0)) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-max-list-scan',
        'maxListScan of a GridFS bucket is an integer of at least 0',
        {
          connection: this.name,
          driver: this.tech,
          maxListScan: given,
          hint: 'maxListScan is the most file documents one list page reads; 0 turns the bound off, a negative or fractional value means nothing.',
          fix: `Set maxListScan of the "${this.name}" bucket (BUCKET_GRIDFS_MAX_LIST_SCAN) to a whole number of at least 0, or leave it out for 100000.`,
        },
      );
    }
  }

  /**
   * The smallest name after every name that starts with `group` (its last character raised by
   * one), so a query from there skips the group; `undefined` when that character is not ASCII,
   * where JavaScript's and MongoDB's orders of names could differ.
   */
  private _pastOf(group: string): string | undefined {
    const code = group.charCodeAt(group.length - 1);
    return group.length === 0 || !(code < 0x7f)
      ? undefined
      : `${group.slice(0, -1)}${String.fromCharCode(code + 1)}`;
  }

  /** `timeoutMS` of a call: `requestTimeoutMs`, 5 minutes by default; `0` (MongoDB's none) is none. */
  private _timeoutOf(): { timeoutMS: number } {
    return { timeoutMS: this.requestTimeoutOf() };
  }

  /** The options of the store: the fields of `DocumentMongodbOptions`. */
  private _storeOptionsOf(): DocumentMongodbOptions {
    const o = this.options;
    return {
      url: o.url,
      database: o.database,
      username: o.username,
      password: o.password,
      scanLimit: o.scanLimit,
    };
  }

  /**
   * An error of opening the store as one the bucket maps: the driver's error under the store's
   * error class, else the store's error as unavailable.
   */
  private _fromStore(e: unknown): unknown {
    if (e instanceof BaseError && !(e instanceof DeveloperError)) {
      const cause = (e as { cause?: unknown }).cause;
      const kind = this.errorClassOf(cause) ?? BucketUnavailableError;
      return BucketReportedError.of(kind, kind.name, e);
    }
    return e;
  }
}
