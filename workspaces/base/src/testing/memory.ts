import type { HookSet } from '@leyyo/core';
import { randomUUID } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import {
  BucketBase,
  BucketConflictError,
  bucketDigest,
  BucketObjectNotFoundError,
  bucketPager,
  BucketRangeError,
  BucketSetup,
  BucketStorageError,
  type BucketErrorClass,
  type BucketLinkRequest,
  type BucketListRequest,
  type BucketListResult,
  type BucketMultipartStart,
  type BucketPart,
  type BucketRead,
  type BucketObjectInfo,
  type BucketRange,
  type BucketOptions,
  type BucketSettings,
  type BucketWrite,
  type BucketHook,
} from '@leyyo/bucket';

/** An object of the memory bucket: its content and what is known of it. */
export interface MemoryEntry {
  /** The content. */
  readonly data: Uint8Array;
  /** What `stat` gives, with the full key. */
  readonly info: BucketObjectInfo;
}

/** The objects of a memory bucket by full key: the `native` of `BucketMemory`. */
export type MemoryObjects = Map<string, MemoryEntry>;

/** A multipart upload of the memory bucket: its full key, what it was started with, its parts. */
interface MemoryUpload {
  readonly key: string;
  readonly start: BucketMultipartStart;
  /** The parts by their number: a copy of the bytes and their tag. */
  readonly parts: Map<number, { readonly data: Uint8Array; readonly etag: string }>;
}

/** The setup of `BucketMemory`: `.configure({})` (the bucket's `name` is optional), `.attach()`. */
export class BucketMemorySetup extends BucketSetup<BucketMemory, BucketOptions> {}

/**
 * A bucket in memory, for tests of code that uses a bucket (`prv.6.8`):
 * `BucketMemory.create('avatars').configure({}).attach()`. It has no config: `.configure(...)`
 * takes only options; without `name` the bucket has the connection's name. It keeps every object
 * while the connection object lives, closing it included, and passes the shared driver suite. Its
 * links are `memory://<bucket>/<key>?method=get&expires=<epoch seconds>` (with `type`, `length`
 * and `disposition` when bound); nothing serves them. Its multipart uploads keep their parts in
 * memory, with the limits of S3 (`partLimits`).
 */
export class BucketMemory extends BucketBase<MemoryObjects> {
  /** Opens at start unless `eager: false` (or `BUCKET_EAGER=false`) says otherwise. */
  static override defaultEager = true;

  private readonly _objects: MemoryObjects = new Map();
  private readonly _uploads = new Map<string, MemoryUpload>();

  /** The setup of a memory bucket. */
  static create(name?: string): BucketMemorySetup {
    return new BucketMemorySetup(
      name,
      (settings, n, _library, hooks) => new BucketMemory(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: BucketSettings<BucketOptions, BucketOptions>,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super('memory', name, settings, undefined, hooks);
  }

  protected open(): Promise<MemoryObjects> {
    return Promise.resolve(this._objects);
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected checkBucket(): Promise<void> {
    return Promise.resolve();
  }

  protected createBucket(): Promise<void> {
    return Promise.resolve();
  }

  protected async writeObject(
    native: MemoryObjects,
    key: string,
    write: BucketWrite,
  ): Promise<string> {
    const data =
      write.body instanceof Uint8Array
        ? new Uint8Array(write.body)
        : new Uint8Array(await buffer(write.body));
    const etag = (await bucketDigest.md5Of(data)).toString('hex');
    // Checked after the last wait, so of two writes that must not replace only one wins.
    if (!write.canOverwrite && native.has(key)) {
      throw this.failure(BucketConflictError, 'put', key);
    }
    native.set(key, {
      data,
      info: {
        key,
        size: data.byteLength,
        etag,
        lastModified: new Date(),
        contentType: write.contentType,
        ...(write.contentDisposition === undefined
          ? {}
          : { contentDisposition: write.contentDisposition }),
        ...(write.cacheControl === undefined ? {} : { cacheControl: write.cacheControl }),
        metadata: { ...write.metadata },
      },
    });
    return etag;
  }

  protected readObject(
    native: MemoryObjects,
    key: string,
    range?: BucketRange,
  ): Promise<BucketRead> {
    const entry = native.get(key);
    if (entry === undefined) {
      return Promise.reject(this.failure(BucketObjectNotFoundError, 'get', key));
    }
    const size = entry.data.byteLength;
    if (range !== undefined && range.start >= size) {
      return Promise.reject(this.failure(BucketRangeError, 'get', key));
    }
    const data =
      range === undefined
        ? entry.data
        : entry.data.subarray(range.start, Math.min(size, (range.end ?? size - 1) + 1));
    return Promise.resolve({ info: entry.info, body: ReadableStream.from([data.slice()]) });
  }

  protected statObject(native: MemoryObjects, key: string): Promise<BucketObjectInfo | undefined> {
    return Promise.resolve(native.get(key)?.info);
  }

  protected listObjects(
    native: MemoryObjects,
    request: BucketListRequest,
  ): Promise<BucketListResult> {
    const items = [...native.values()].map(({ info }) => ({
      key: info.key,
      size: info.size,
      etag: info.etag,
      lastModified: info.lastModified,
    }));
    return Promise.resolve(bucketPager.page(items, request));
  }

  protected copyObject(
    native: MemoryObjects,
    from: string,
    to: string,
    canOverwrite: boolean,
  ): Promise<string> {
    const entry = native.get(from);
    if (entry === undefined) {
      return Promise.reject(this.failure(BucketObjectNotFoundError, 'copy', from));
    }
    if (!canOverwrite && native.has(to)) {
      return Promise.reject(this.failure(BucketConflictError, 'copy', to));
    }
    native.set(to, {
      data: entry.data,
      info: { ...entry.info, key: to, lastModified: new Date() },
    });
    return Promise.resolve(entry.info.etag);
  }

  protected deleteObjects(native: MemoryObjects, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      native.delete(key);
    }
    return Promise.resolve();
  }

  protected signLink(
    _native: MemoryObjects,
    key: string,
    request: BucketLinkRequest,
  ): Promise<string> {
    const expires = Math.floor(Date.now() / 1000) + request.expiresInSeconds;
    const path = key.split('/').map(encodeURIComponent).join('/');
    const url = new URL(`memory://${this.bucketName}/${path}`);
    url.searchParams.set('method', request.method);
    url.searchParams.set('expires', String(expires));
    if (request.contentType !== undefined) {
      url.searchParams.set('type', request.contentType);
    }
    if (request.contentLengthBytes !== undefined) {
      url.searchParams.set('length', String(request.contentLengthBytes));
    }
    if (request.contentDisposition !== undefined) {
      url.searchParams.set('disposition', request.contentDisposition);
    }
    return Promise.resolve(url.toString());
  }

  /**
   *
   */
  override get hasMultipart(): boolean {
    return true;
  }

  protected override startParts(
    _native: MemoryObjects,
    key: string,
    start: BucketMultipartStart,
  ): Promise<string> {
    const uploadId = randomUUID();
    this._uploads.set(uploadId, { key, start, parts: new Map() });
    return Promise.resolve(uploadId);
  }

  protected override async writePart(
    _native: MemoryObjects,
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
  ): Promise<string> {
    const upload = this._memoryUploadOf(key, uploadId);
    if (upload === undefined) {
      throw this.failure(BucketObjectNotFoundError, 'multipart', key);
    }
    // A copy: the caller may use its bytes again once the call settles.
    const data = new Uint8Array(bytes);
    const etag = await bucketDigest.tagOf(data);
    upload.parts.set(partNumber, { data, etag });
    return etag;
  }

  protected override async completeParts(
    native: MemoryObjects,
    key: string,
    uploadId: string,
    parts: readonly BucketPart[],
  ): Promise<string> {
    const upload = this._memoryUploadOf(key, uploadId);
    if (upload === undefined) {
      throw this.failure(BucketObjectNotFoundError, 'multipart', key);
    }
    const chunks: Uint8Array[] = [];
    for (const part of parts) {
      const written = upload.parts.get(part.partNumber);
      if (written?.etag !== part.etag) {
        throw this.partFailure(key);
      }
      chunks.push(written.data);
    }
    this._uploads.delete(uploadId);
    return this.writeObject(native, key, {
      ...upload.start,
      body: new Uint8Array(Buffer.concat(chunks)),
      canOverwrite: true,
    });
  }

  protected override abortParts(
    _native: MemoryObjects,
    key: string,
    uploadId: string,
  ): Promise<void> {
    if (this._memoryUploadOf(key, uploadId) !== undefined) {
      this._uploads.delete(uploadId);
    }
    return Promise.resolve();
  }

  /** The upload of the id, when it writes the key. */
  private _memoryUploadOf(key: string, uploadId: string): MemoryUpload | undefined {
    const upload = this._uploads.get(uploadId);
    return upload?.key === key ? upload : undefined;
  }

  /** A memory bucket throws the errors of the base itself; anything else is a storage error. */
  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    return e instanceof BucketStorageError ? BucketStorageError : undefined;
  }
}
