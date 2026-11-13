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
  BucketSetup,
  BucketUnavailableError,
  type BucketErrorClass,
  type BucketHook,
  type BucketListItem,
  type BucketListRequest,
  type BucketListResult,
  type BucketObject,
  type BucketObjectInfo,
  type BucketRange,
  type BucketSettings,
  type BucketWrite,
} from '@leyyo/bucket';
import { documents } from '@leyyo/document';
import { DocumentMongodb, mongodb, type DocumentMongodbOptions } from '@leyyo/document-mongodb';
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
  50: BucketUnavailableError,
  // DuplicateKey
  11000: BucketConflictError,
};

/** Errors of the driver when the server cannot be reached or the client is closed. */
const UNAVAILABLE: readonly (abstract new (...args: never[]) => Error)[] = [
  mongodb.MongoNetworkError,
  mongodb.MongoServerSelectionError,
  mongodb.MongoTopologyClosedError,
  mongodb.MongoClientClosedError,
  mongodb.MongoNotConnectedError,
  mongodb.MongoOperationTimeoutError,
];

/** The newest revision first. */
const NEWEST = { uploadDate: -1, _id: -1 } as const;
/** How many keys one delete query takes. */
const DELETE_BATCH = 1000;

/** A failure the driver reports itself; `errorClassOf` maps it by its kind. */
class GridfsFailure extends Error {
  readonly kind: BucketErrorClass;

  constructor(kind: BucketErrorClass, cause?: unknown) {
    super(kind.name, cause === undefined ? undefined : { cause });
    this.kind = kind;
  }
}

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
          bucket: this.name,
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
   * @throws {DeveloperError} `leyyo.bucket.ambiguous-share` when several attached stores match.
   */
  protected async open(): Promise<BucketGridfsClient> {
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
    const { name, chunkSizeBytes, requestTimeoutMs } = this.options;
    const db = store.connected.db;
    return {
      gridfs: new mongodb.GridFSBucket(db, {
        bucketName: name,
        ...(chunkSizeBytes === undefined ? {} : { chunkSizeBytes }),
        ...(requestTimeoutMs === undefined ? {} : { timeoutMS: requestTimeoutMs }),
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
      throw new GridfsFailure(BucketNotFoundError);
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
      throw new GridfsFailure(BucketConflictError);
    }
    const metadata: FileMetadata = {
      contentType: write.contentType,
      ...(write.contentDisposition === undefined
        ? {}
        : { contentDisposition: write.contentDisposition }),
      ...(write.cacheControl === undefined ? {} : { cacheControl: write.cacheControl }),
      user: { ...write.metadata },
    };
    const body =
      write.body instanceof Readable ? write.body : Readable.from([Buffer.from(write.body)]);
    return this._upload(native, key, metadata, body, write.canOverwrite);
  }

  protected async readObject(
    native: BucketGridfsClient,
    key: string,
    range?: BucketRange,
  ): Promise<BucketObject> {
    const file = await this._newestOf(native, key);
    if (file === undefined) {
      throw new GridfsFailure(BucketObjectNotFoundError);
    }
    if (range !== undefined && range.start >= file.length) {
      throw new GridfsFailure(BucketRangeError);
    }
    // GridFS takes the end after the last byte, at most the length; it needs the end with a start.
    const body = native.gridfs.openDownloadStream(file._id, {
      ...(range === undefined
        ? {}
        : { start: range.start, end: Math.min((range.end ?? file.length) + 1, file.length) }),
      ...this._timeoutOf(),
    });
    return { info: this._infoOf(file), body };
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
   * `bucketPager`, so a group is never split between pages.
   */
  protected async listObjects(
    native: BucketGridfsClient,
    request: BucketListRequest,
  ): Promise<BucketListResult> {
    const after =
      request.cursor === undefined
        ? undefined
        : Buffer.from(request.cursor, 'base64url').toString();
    const filter: mongodb.Filter<mongodb.GridFSFile> = {
      filename: {
        ...(request.prefix === '' ? {} : { $regex: `^${this._escape(request.prefix)}` }),
        ...(after === undefined ? {} : { $gt: after }),
      },
    };
    const cursor = native.files.find(filter, {
      sort: { filename: 1, uploadDate: 1, _id: 1 },
      projection: { _id: 1, filename: 1, length: 1, uploadDate: 1 },
      ...this._timeoutOf(),
    });
    const entries: { token: string; item?: BucketListItem }[] = [];
    let isMore = false;
    try {
      for await (const file of cursor) {
        const last = entries.at(-1);
        const group = this._groupOf(file.filename, request);
        const token = group ?? file.filename;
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
      }
    } finally {
      await cursor.close();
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
  ): Promise<string> {
    const source = await this._newestOf(native, from);
    if (source === undefined) {
      throw new GridfsFailure(BucketObjectNotFoundError);
    }
    if (!canOverwrite && (await this._newestOf(native, to)) !== undefined) {
      throw new GridfsFailure(BucketConflictError);
    }
    const body = native.gridfs.openDownloadStream(source._id, this._timeoutOf());
    return this._upload(native, to, source.metadata ?? {}, body, canOverwrite);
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
        bucket: this.name,
        tech: this.tech,
        hint: 'GridFS keeps objects in MongoDB, which has no signed links.',
        fix: 'Serve the object through the application (bucket.get(...)), or use a driver of an object storage.',
      }),
    );
  }

  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    if (e instanceof GridfsFailure) {
      return e.kind;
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
   * the write is undone when an older revision exists.
   */
  private async _upload(
    native: BucketGridfsClient,
    key: string,
    metadata: FileMetadata,
    body: Readable,
    canOverwrite: boolean,
  ): Promise<string> {
    const upload = native.gridfs.openUploadStream(key, { metadata, ...this._timeoutOf() });
    try {
      await pipeline(body, upload);
    } catch (e) {
      // The chunks written so far; the file document is written only at the end.
      await upload.abort().catch(() => undefined);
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
      throw new GridfsFailure(BucketConflictError);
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

  /** The group of a key under the delimiter, ending with it, or `undefined`. */
  private _groupOf(key: string, request: BucketListRequest): string | undefined {
    if (request.delimiter === undefined) {
      return undefined;
    }
    const index = key.indexOf(request.delimiter, request.prefix.length);
    return index < 0 ? undefined : key.slice(0, index + request.delimiter.length);
  }

  /** A text as a regular expression that matches only itself. */
  private _escape(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** `timeoutMS` of a call when the options give `requestTimeoutMs`. */
  private _timeoutOf(): { timeoutMS?: number } {
    const timeout = this.options.requestTimeoutMs;
    return timeout === undefined ? {} : { timeoutMS: timeout };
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
      return new GridfsFailure(this.errorClassOf(cause) ?? BucketUnavailableError, e);
    }
    return e;
  }
}
