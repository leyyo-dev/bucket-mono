import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Storage, type File, type FileMetadata, type StorageOptions } from '@google-cloud/storage';
import { logger, type HookSet } from '@leyyo/core';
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
  type BucketLinkRequest,
  type BucketListRequest,
  type BucketListResult,
  type BucketObject,
  type BucketObjectInfo,
  type BucketRange,
  type BucketSettings,
  type BucketWrite,
  type BucketHook,
} from '@leyyo/bucket';
import { BucketGcsConfig, type BucketGcsOptions } from './config/gcs.config.ts';

/**
 * The library's own options of `.native(...)`: the options of `@google-cloud/storage`'s `Storage`
 * (`authClient`, `credentials`, `retryOptions`, `universeDomain`, ...). The project and the
 * endpoint are the options'.
 */
export type BucketGcsNative = Omit<StorageOptions, 'projectId' | 'apiEndpoint'>;

/** The setup of `BucketGcs`: `.configure(...)`, `.native(...)` with the `Storage` options, `.attach()`. */
export class BucketGcsSetup extends BucketSetup<
  BucketGcs,
  BucketGcsOptions,
  BucketGcsOptions,
  BucketGcsNative
> {}

/** The keys of the client's options that the options of the bucket set. */
const OWN_KEYS = ['projectId', 'apiEndpoint'] as const;

/** A scheme at the start of an endpoint. */
const SCHEME = /^\w+:\/\//;

/** HTTP statuses of a GCS answer. */
const STATUSES: Readonly<Record<number, BucketErrorClass>> = {
  401: BucketAuthenticationError,
  403: BucketAuthenticationError,
  404: BucketObjectNotFoundError,
  409: BucketConflictError,
  412: BucketConflictError,
  416: BucketRangeError,
  429: BucketUnavailableError,
  500: BucketUnavailableError,
  502: BucketUnavailableError,
  503: BucketUnavailableError,
  504: BucketUnavailableError,
};

/** Error codes of Node.js sockets. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
]);

/** A failure the driver reports itself; `errorClassOf` maps it by its kind. */
class GcsFailure extends Error {
  readonly kind: BucketErrorClass;

  constructor(kind: BucketErrorClass) {
    super(kind.name);
    this.kind = kind;
  }
}

/** Only an object that does not exist yet: generation 0. */
const CREATE_ONLY = { preconditionOpts: { ifGenerationMatch: 0 } } as const;
const DELETE_BATCH = 100;

/**
 * A bucket of Google Cloud Storage through `@google-cloud/storage`:
 * `BucketGcs.create().configure(BUCKET_GCS_CONFIG).attach()` reads `BUCKET_GCS_*`,
 * `.configure({ name, projectId })` takes the options.
 * `canOverwrite: false` is atomic (`ifGenerationMatch: 0`), for `put` and `copy`. Links are V4
 * signed URLs; they need credentials with a private key (a service account), not those of the
 * metadata server alone.
 */
export class BucketGcs extends BucketBase<Storage, BucketGcsOptions> {
  private readonly _library: BucketGcsNative;

  /** The setup of a GCS bucket. */
  static create(name?: string): BucketGcsSetup {
    return new BucketGcsSetup(
      name,
      (settings, n, library, hooks) => new BucketGcs(n, settings, library, hooks),
      BucketGcsConfig,
    );
  }

  protected constructor(
    name: string,
    settings: BucketSettings<BucketGcsOptions, BucketGcsOptions>,
    library: BucketGcsNative | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super('gcs', name, settings, library, hooks);
    this._library = library ?? {};
  }

  /**
   * Creates the client: `.native(...)`, the options over it. With an endpoint the client goes to
   * it also when `STORAGE_EMULATOR_HOST` names another one.
   */
  protected open(): Promise<Storage> {
    const options = this._optionsOf();
    const storage = new Storage(options);
    if (options.apiEndpoint !== undefined) {
      // The library takes STORAGE_EMULATOR_HOST over apiEndpoint for its JSON API requests.
      storage.baseUrl = `${storage.apiEndpoint}/storage/v1`;
    }
    return Promise.resolve(storage);
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected async checkBucket(native: Storage): Promise<void> {
    const [exists] = await native.bucket(this.bucketName).exists();
    if (!exists) {
      throw new GcsFailure(BucketNotFoundError);
    }
  }

  protected async createBucket(native: Storage): Promise<void> {
    const [exists] = await native.bucket(this.bucketName).exists();
    if (exists) {
      return;
    }
    try {
      await native.createBucket(this.bucketName);
    } catch (e) {
      if (this._statusOf(e) !== 409) {
        throw e;
      }
    }
  }

  protected async writeObject(native: Storage, key: string, write: BucketWrite): Promise<string> {
    const file = this._fileOf(native, key);
    const options = {
      contentType: write.contentType,
      metadata: {
        contentType: write.contentType,
        ...(write.contentDisposition === undefined
          ? {}
          : { contentDisposition: write.contentDisposition }),
        ...(write.cacheControl === undefined ? {} : { cacheControl: write.cacheControl }),
        metadata: { ...write.metadata },
      },
      ...(write.canOverwrite ? {} : CREATE_ONLY),
    };
    if (write.body instanceof Readable) {
      await pipeline(write.body, file.createWriteStream(options));
    } else {
      await file.save(Buffer.from(write.body), { ...options, resumable: false });
    }
    return file.metadata.etag ?? (await file.getMetadata())[0].etag ?? '';
  }

  protected async readObject(
    native: Storage,
    key: string,
    range?: BucketRange,
  ): Promise<BucketObject> {
    const file = this._fileOf(native, key);
    const [metadata] = await file.getMetadata();
    const info = this._infoOf(key, metadata);
    if (range !== undefined && range.start >= info.size) {
      throw new GcsFailure(BucketRangeError);
    }
    const body = file.createReadStream({
      // A part has no checksum of its own.
      ...(range === undefined ? {} : { start: range.start, validation: false as const }),
      ...(range?.end === undefined ? {} : { end: range.end }),
    });
    return { info, body };
  }

  protected async statObject(native: Storage, key: string): Promise<BucketObjectInfo | undefined> {
    try {
      const [metadata] = await this._fileOf(native, key).getMetadata();
      return this._infoOf(key, metadata);
    } catch (e) {
      if (this._statusOf(e) === 404) {
        return undefined;
      }
      throw e;
    }
  }

  protected async listObjects(
    native: Storage,
    request: BucketListRequest,
  ): Promise<BucketListResult> {
    const [files, next, answer] = await native.bucket(this.bucketName).getFiles({
      prefix: request.prefix,
      maxResults: request.limit,
      autoPaginate: false,
      ...(request.delimiter === undefined ? {} : { delimiter: request.delimiter }),
      ...(request.cursor === undefined ? {} : { pageToken: request.cursor }),
    });
    const prefixes = (answer as { prefixes?: string[] } | undefined)?.prefixes ?? [];
    const token = (next as { pageToken?: string } | null | undefined)?.pageToken;
    return {
      items: files.map((f) => {
        const info = this._infoOf(f.name, f.metadata);
        return { key: info.key, size: info.size, etag: info.etag, lastModified: info.lastModified };
      }),
      prefixes: [...prefixes].sort(),
      ...(token === undefined ? {} : { cursor: token }),
    };
  }

  protected async copyObject(
    native: Storage,
    from: string,
    to: string,
    canOverwrite: boolean,
  ): Promise<string> {
    // GCS keeps the precondition on a copy, fake-gcs-server does not; the check covers it there.
    if (!canOverwrite && (await this.statObject(native, to)) !== undefined) {
      throw new GcsFailure(BucketConflictError);
    }
    const [copy] = await this._fileOf(native, from).copy(
      this._fileOf(native, to),
      canOverwrite ? {} : CREATE_ONLY,
    );
    return copy.metadata.etag ?? (await copy.getMetadata())[0].etag ?? '';
  }

  protected async deleteObjects(native: Storage, keys: readonly string[]): Promise<void> {
    for (let index = 0; index < keys.length; index += DELETE_BATCH) {
      await Promise.all(
        keys
          .slice(index, index + DELETE_BATCH)
          .map((k) => this._fileOf(native, k).delete({ ignoreNotFound: true })),
      );
    }
  }

  protected async signLink(
    native: Storage,
    key: string,
    request: BucketLinkRequest,
  ): Promise<string> {
    const [url] = await this._fileOf(native, key).getSignedUrl({
      version: 'v4',
      action: request.method === 'put' ? 'write' : 'read',
      expires: Date.now() + request.expiresInSeconds * 1000,
      ...(request.contentType === undefined ? {} : { contentType: request.contentType }),
      ...(request.contentDisposition === undefined
        ? {}
        : { responseDisposition: request.contentDisposition }),
    });
    return url;
  }

  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    if (e instanceof GcsFailure) {
      return e.kind;
    }
    const status = this._statusOf(e);
    if (status !== undefined) {
      return STATUSES[status];
    }
    const code =
      typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string'
        ? e.code
        : undefined;
    return code !== undefined && NETWORK_CODES.has(code) ? BucketUnavailableError : undefined;
  }

  /** The options of the client: `.native(...)`, the options over it. */
  private _optionsOf(): StorageOptions {
    const { projectId, apiEndpoint, requestTimeoutMs } = this.resolved();
    const log = logger.named(this);
    for (const key of OWN_KEYS) {
      if ((this._library as StorageOptions)[key] !== undefined) {
        log.warn(`${key} of .native(...) is overridden by the options`, { bucket: this.name });
      }
    }
    if (requestTimeoutMs !== undefined && this._library.timeout !== undefined) {
      log.warn('The timeout of .native(...) is replaced by requestTimeoutMs', {
        bucket: this.name,
      });
    }
    const endpoint = this._endpointOf(apiEndpoint);
    return {
      ...this._library,
      ...(projectId === undefined ? {} : { projectId }),
      ...(endpoint === undefined ? {} : { apiEndpoint: endpoint }),
      ...(requestTimeoutMs === undefined ? {} : { timeout: requestTimeoutMs }),
    };
  }

  /**
   * The endpoint with its scheme: `host:port` (how emulators are named) is reached over `http://`;
   * empty is none.
   */
  private _endpointOf(endpoint: string | undefined): string | undefined {
    if (endpoint === undefined || endpoint === '') {
      return undefined;
    }
    return SCHEME.test(endpoint) ? endpoint : `http://${endpoint}`;
  }

  /** The file of a full key. */
  private _fileOf(native: Storage, key: string): File {
    return native.bucket(this.bucketName).file(key);
  }

  /** What the storage knows of an object, from its metadata. */
  private _infoOf(key: string, metadata: FileMetadata): BucketObjectInfo {
    const custom = metadata.metadata ?? {};
    return {
      key,
      size: Number(metadata.size ?? 0),
      etag: metadata.etag ?? '',
      lastModified: new Date(metadata.updated ?? 0),
      contentType: metadata.contentType ?? 'application/octet-stream',
      ...(metadata.contentDisposition === undefined
        ? {}
        : { contentDisposition: metadata.contentDisposition }),
      ...(metadata.cacheControl === undefined ? {} : { cacheControl: metadata.cacheControl }),
      metadata: Object.fromEntries(
        Object.entries(custom).flatMap(([k, v]) => (v === null ? [] : [[k, String(v)]])),
      ),
    };
  }

  /** The HTTP status of a library error (`ApiError.code`). */
  private _statusOf(e: unknown): number | undefined {
    return typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'number'
      ? e.code
      : undefined;
  }
}
