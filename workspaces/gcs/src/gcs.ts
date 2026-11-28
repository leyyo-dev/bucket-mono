import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { File, FileMetadata, Storage, StorageOptions } from '@google-cloud/storage';
import { logger, type HookSet } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketBase,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketQuotaError,
  BucketRangeError,
  BucketReportedError,
  BucketSetup,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
  type BucketErrorClass,
  type BucketLinkRequest,
  type BucketListRequest,
  type BucketListResult,
  type BucketRead,
  type BucketObjectInfo,
  type BucketRange,
  type BucketSettings,
  type BucketWrite,
  type BucketHook,
} from '@leyyo/bucket';
import { gcpCredentials } from '@leyyo/cloud-gcp';
import { BucketGcsConfig, type BucketGcsOptions } from './config/gcs.config.ts';

const log = logger.named('leyyo.bucket.BucketGcs');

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

/** The options of `.native(...)` that log in; with one, the credentials of the options are not used. */
const NATIVE_LOGINS = ['authClient', 'credentials', 'keyFilename'] as const;

/** A scheme at the start of an endpoint. */
const SCHEME = /^\w+:\/\//;

/** The reasons of a GCS error for a rate limit. */
const RATE_LIMITS: ReadonlySet<string> = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

/** HTTP statuses of a GCS answer. */
const STATUSES: Readonly<Record<number, BucketErrorClass>> = {
  401: BucketAuthenticationError,
  403: BucketAuthenticationError,
  404: BucketObjectNotFoundError,
  409: BucketConflictError,
  412: BucketConflictError,
  416: BucketRangeError,
  408: BucketTimeoutError,
  429: BucketQuotaError,
  // A server that answers is reached (dsr.10.1): its failures never take the connection down.
  500: BucketStorageError,
  502: BucketStorageError,
  503: BucketQuotaError,
  504: BucketTimeoutError,
};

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
   * it also when `STORAGE_EMULATOR_HOST` names another one. The login: what `.native(...)` gives
   * (`authClient`, `credentials`), else the credentials of `@leyyo/cloud-gcp` when the options name
   * a source (`credentialsJson`, `impersonateServiceAccount`), else the library's own Application
   * Default Credentials. Loads `@google-cloud/storage` on the first open.
   * @throws {DeveloperError} `leyyo.cloud.gcp.invalid-credentials` when `credentialsJson` is not a
   * JSON object.
   */
  protected async open(): Promise<Storage> {
    const options = this._optionsOf();
    const resolved = this.resolved();
    // `credentials` and `keyFilename` are deprecated by the library, but an application may still
    // give them; read by name, so they are only noticed, never used here.
    const library = this._library as Readonly<Record<string, unknown>>;
    const hasOwnLogin = NATIVE_LOGINS.some((i) => library[i] !== undefined);
    if (!hasOwnLogin && gcpCredentials.hasSource(resolved)) {
      // The GoogleAuth of @leyyo/cloud-gcp may come from another copy of google-auth-library,
      // whose private members TypeScript tells apart; the library only calls its public API.
      const auth: unknown = await gcpCredentials.authOf(resolved);
      options.authClient = auth as NonNullable<StorageOptions['authClient']>;
    }
    // Loaded on the first open: an application whose bucket never opens never loads it.
    const { Storage } = await import('@google-cloud/storage');
    const storage = new Storage(options);
    if (options.apiEndpoint !== undefined) {
      // The library takes STORAGE_EMULATOR_HOST over apiEndpoint for its JSON API requests.
      storage.baseUrl = `${storage.apiEndpoint}/storage/v1`;
    }
    return storage;
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected async checkBucket(native: Storage): Promise<void> {
    const [exists] = await native.bucket(this.bucketName).exists();
    if (!exists) {
      throw new BucketReportedError(BucketNotFoundError);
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
      if (this.fieldOf(e, 'code') !== 409) {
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
    if (!(write.body instanceof Uint8Array)) {
      // A resumable upload goes through gaxios, whose timeout would limit the whole upload; the
      // stream is limited where the storage stalls instead.
      await this.idleWrite(write.body, this.requestTimeoutOf(), (body) =>
        pipeline(Readable.fromWeb(body), file.createWriteStream(options)),
      );
    } else {
      await file.save(Buffer.from(write.body), { ...options, resumable: false });
    }
    return file.metadata.etag ?? (await file.getMetadata())[0].etag ?? '';
  }

  protected async readObject(
    native: Storage,
    key: string,
    range?: BucketRange,
  ): Promise<BucketRead> {
    const [metadata] = await this._fileOf(native, key).getMetadata();
    const info = this._infoOf(key, metadata);
    if (range !== undefined && range.start >= info.size) {
      throw new BucketReportedError(BucketRangeError);
    }
    // The bytes of the generation the info is of: an overwrite in between never pairs the old
    // size and etag with the new bytes (that read fails as not found instead).
    const body = this._fileOf(native, key, metadata.generation).createReadStream({
      // A part has no checksum of its own.
      ...(range === undefined ? {} : { start: range.start, validation: false as const }),
      ...(range?.end === undefined ? {} : { end: range.end }),
    });
    return { info, body: Readable.toWeb(body) as ReadableStream<Uint8Array> };
  }

  protected async statObject(native: Storage, key: string): Promise<BucketObjectInfo | undefined> {
    try {
      const [metadata] = await this._fileOf(native, key).getMetadata();
      return this._infoOf(key, metadata);
    } catch (e) {
      if (this.fieldOf(e, 'code') === 404) {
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
      throw new BucketReportedError(BucketConflictError);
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
      // A signed range is checked by GCS against the body; the uploader sends the header as signed.
      ...(request.contentLengthBytes === undefined
        ? {}
        : {
            extensionHeaders: {
              'x-goog-content-length-range': `${String(request.contentLengthBytes)},${String(request.contentLengthBytes)}`,
            },
          }),
      ...(request.contentDisposition === undefined
        ? {}
        : { responseDisposition: request.contentDisposition }),
    });
    return url;
  }

  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    // GCS gives the HTTP status in `code`, a socket its error code.
    const code = this.fieldOf(e, 'code');
    if (typeof code === 'number') {
      return this._isRateLimit(e) ? BucketQuotaError : STATUSES[code];
    }
    // The library's own time limit, never a server that cannot be reached: gaxios names the
    // DOMException of its timer (`TimeoutError`), teeny-request (streams) gives `ETIMEDOUT` with
    // the type `request-timeout`.
    if (code === 'TimeoutError' || this.fieldOf(e, 'type') === 'request-timeout') {
      return BucketTimeoutError;
    }
    return this.isNetworkCode(code) ? BucketUnavailableError : undefined;
  }

  /**
   * Whether the API refused the request for a rate limit by the reason of its error, which it may
   * answer with 403 as well as 429.
   */
  private _isRateLimit(e: unknown): boolean {
    const errors = this.fieldOf(e, 'errors');
    return (
      Array.isArray(errors) &&
      errors.some((i: unknown) => {
        const reason = this.fieldOf(i, 'reason');
        return typeof reason === 'string' && RATE_LIMITS.has(reason);
      })
    );
  }

  /** The options of the client: `.native(...)`, the options over it. */
  private _optionsOf(): StorageOptions {
    const { projectId, apiEndpoint, requestTimeoutMs } = this.resolved();
    this.warnOverridden(this._library, OWN_KEYS);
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
      // The library's timeout is an idle one (its timer restarts with every chunk), so a long
      // download is never cut; a resumable upload is limited by idleWrite instead.
      ...(requestTimeoutMs === undefined && this._library.timeout !== undefined
        ? {}
        : { timeout: this.requestTimeoutOf() }),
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

  /** The file of a full key; of one generation when it is given. */
  private _fileOf(native: Storage, key: string, generation?: number | string): File {
    return native
      .bucket(this.bucketName)
      .file(key, generation === undefined ? undefined : { generation });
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
}
