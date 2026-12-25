import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  CreateWriteStreamOptions,
  File,
  FileMetadata,
  Storage,
  StorageOptions,
} from '@google-cloud/storage';
import { logger, type HookSet } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketBase,
  BucketConflictError,
  bucketDigest,
  BucketInputError,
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
  type BucketMultipartStart,
  type BucketPart,
  type BucketPartLimits,
  type BucketRead,
  type BucketObjectInfo,
  type BucketRange,
  type BucketSettings,
  type BucketWrite,
  type BucketHook,
  type BucketTransport,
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
 * The metadata of a create-only put that tells the write from another one: a random text per call,
 * never given to callers, whose names have no `-`.
 */
const WRITE_TOKEN = 'leyyo-write';
/** The most source objects of one compose request. */
const COMPOSE_SOURCES = 32;
/**
 * The limits of the parts: compose takes parts of any size (an object is at most 5 TiB) and sets
 * no limit on the components of an object; S3's 10000 parts keep the chained composes of one
 * completion at 323.
 */
const PART_LIMITS: BucketPartLimits = Object.freeze({
  minPartBytes: 1,
  maxPartBytes: 5 * 1024 * 1024 * 1024 * 1024,
  maxParts: 10_000,
});
/** The folder of the part objects, under the prefix of the connection. */
const PARTS = '.leyyo-parts';
/** The object of an upload in its folder: its key and headers. */
const UPLOAD_FILE = 'upload.json';
/** An upload id made by `startParts`. */
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * The entity tag of a part: the tag of its bytes (`bucketDigest.tagOf`), 32 hex characters; a part
 * written before 2026-12-23 has its MD5 there, of the same form.
 */
const PART_TAG = /^[0-9a-f]{32}$/;

/** What the object of an upload holds. */
interface GcsUpload {
  readonly key: string;
  readonly start: BucketMultipartStart;
}

/**
 * A bucket of Google Cloud Storage through `@google-cloud/storage`:
 * `BucketGcs.create().configure(BUCKET_GCS_CONFIG).attach()` reads `BUCKET_GCS_*`,
 * `.configure({ name, projectId })` takes the options.
 * `canOverwrite: false` is atomic (`ifGenerationMatch: 0`), for `put` and `copy`. Links are V4
 * signed URLs; they need credentials with a private key (a service account), not those of the
 * metadata server alone.
 *
 * Multipart uploads compose part objects, so parts are taken in any order like S3's: an upload is
 * the folder `.leyyo-parts/<id>/` under the prefix of the connection (hidden from `list`), with
 * `upload.json` (its key and headers) and a part object `<number>-<tag>` per part; the completion
 * composes the parts in the order of their numbers, 32 at a time and chained for more, into the
 * object, then deletes the folder; an abort deletes it. An upload never completed or aborted keeps
 * its parts: a lifecycle rule of the bucket (`matchesPrefix: ['.leyyo-parts/']`, an age of some
 * days) removes them.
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
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660); none
   * when the options give none (the provider's own `https` address).
   */
  protected override transportOf(options: BucketGcsOptions): readonly BucketTransport[] {
    // A `host:port` endpoint (an emulator) is reached over plain `http://`.
    const endpoint = this._endpointOf(options.apiEndpoint);
    return endpoint === undefined ? [] : [{ address: endpoint }];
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
    const [exists] = await this._bounded(() => native.bucket(this.bucketName).exists());
    if (!exists) {
      throw new BucketReportedError(BucketNotFoundError);
    }
  }

  protected async createBucket(native: Storage): Promise<void> {
    const [exists] = await this._bounded(() => native.bucket(this.bucketName).exists());
    if (exists) {
      return;
    }
    try {
      await this._bounded(() => native.createBucket(this.bucketName));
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
      await this.idleWrite(write.body, this._limitMs(), (body) =>
        pipeline(
          Readable.fromWeb(body),
          file.createWriteStream(options),
          write.signal === undefined ? {} : { signal: write.signal },
        ),
      );
    } else if (write.canOverwrite || write.signal !== undefined) {
      await this._save(file, write.body, { ...options, resumable: false }, write.signal);
    } else {
      await this._saveNew(file, write.body, { ...options, resumable: false });
    }
    return file.metadata.etag ?? (await this._bounded(() => file.getMetadata()))[0].etag ?? '';
  }

  protected async readObject(
    native: Storage,
    key: string,
    range?: BucketRange,
  ): Promise<BucketRead> {
    const [metadata] = await this._bounded(() => this._fileOf(native, key).getMetadata());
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
    return {
      info,
      isDecoded: metadata.contentEncoding === 'gzip',
      body: this.idleRead(Readable.toWeb(body) as ReadableStream<Uint8Array>, this._limitMs()),
    };
  }

  protected async statObject(native: Storage, key: string): Promise<BucketObjectInfo | undefined> {
    try {
      const [metadata] = await this._bounded(() => this._fileOf(native, key).getMetadata());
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
    const [files, next, answer] = await this._bounded(() =>
      native.bucket(this.bucketName).getFiles({
        prefix: request.prefix,
        maxResults: request.limit,
        autoPaginate: false,
        ...(request.delimiter === undefined ? {} : { delimiter: request.delimiter }),
        ...(request.cursor === undefined ? {} : { pageToken: request.cursor }),
      }),
    );
    const prefixes = (answer as { prefixes?: string[] } | undefined)?.prefixes ?? [];
    const token = (next as { pageToken?: string } | null | undefined)?.pageToken;
    const parts = `${this._partsRoot()}/`;
    return {
      // The part objects of multipart uploads are never listed.
      items: files
        .filter((f) => !f.name.startsWith(parts))
        .map((f) => {
          const info = this._infoOf(f.name, f.metadata);
          return {
            key: info.key,
            size: info.size,
            etag: info.etag,
            lastModified: info.lastModified,
          };
        }),
      prefixes: prefixes.filter((p) => p !== parts).sort(),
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
    const [copy] = await this._bounded(() =>
      this._fileOf(native, from).copy(this._fileOf(native, to), canOverwrite ? {} : CREATE_ONLY),
    );
    return copy.metadata.etag ?? (await this._bounded(() => copy.getMetadata()))[0].etag ?? '';
  }

  protected async deleteObjects(native: Storage, keys: readonly string[]): Promise<void> {
    for (let index = 0; index < keys.length; index += DELETE_BATCH) {
      await Promise.all(
        keys
          .slice(index, index + DELETE_BATCH)
          .map((k) =>
            this._bounded(() => this._fileOf(native, k).delete({ ignoreNotFound: true })),
          ),
      );
    }
  }

  protected async signLink(
    native: Storage,
    key: string,
    request: BucketLinkRequest,
  ): Promise<string> {
    // The IAM API signs when the credentials hold no private key.
    const [url] = await this._bounded(() =>
      this._fileOf(native, key).getSignedUrl({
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
      }),
    );
    return url;
  }

  /**
   *
   */
  override get hasMultipart(): boolean {
    return true;
  }

  /**
   *
   */
  override get partLimits(): BucketPartLimits {
    return PART_LIMITS;
  }

  protected override async startParts(
    native: Storage,
    key: string,
    start: BucketMultipartStart,
  ): Promise<string> {
    const uploadId = randomUUID();
    const upload: GcsUpload = { key, start };
    await this._bounded(() =>
      this._fileOf(native, this._partKeyOf(uploadId, UPLOAD_FILE)).save(JSON.stringify(upload), {
        contentType: 'application/json',
        resumable: false,
      }),
    );
    return uploadId;
  }

  protected override async writePart(
    native: Storage,
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<string> {
    await this._uploadOf(native, key, uploadId);
    const etag = await bucketDigest.tagOf(bytes);
    await this._save(
      this._fileOf(native, this._partKeyOf(uploadId, this._partNameOf(partNumber, etag))),
      bytes,
      { contentType: 'application/octet-stream', resumable: false },
      signal,
    );
    return etag;
  }

  protected override async completeParts(
    native: Storage,
    key: string,
    uploadId: string,
    parts: readonly BucketPart[],
  ): Promise<string> {
    const { start } = await this._uploadOf(native, key, uploadId);
    if (parts.some((p) => !PART_TAG.test(p.etag))) {
      throw this.partFailure(key);
    }
    const sizes = new Map(
      (await this._partFilesOf(native, uploadId)).map((f) => [f.name, Number(f.metadata.size)]),
    );
    const names = parts.map((p) =>
      this._partKeyOf(uploadId, this._partNameOf(p.partNumber, p.etag)),
    );
    if (names.some((n, index) => sizes.get(n) !== parts[index]?.sizeBytes)) {
      throw this.partFailure(key);
    }
    const etag = await this._compose(native, key, uploadId, names, start);
    try {
      await this._dropParts(native, uploadId);
    } catch (e) {
      // The object is written; the parts left behind go with the lifecycle rule of the bucket.
      log.warn('The parts of a completed upload were not deleted', {
        bucket: this.name,
        uploadId,
        error: e,
      });
    }
    return etag;
  }

  protected override async abortParts(
    native: Storage,
    key: string,
    uploadId: string,
  ): Promise<void> {
    if (!UPLOAD_ID.test(uploadId)) {
      return;
    }
    const upload = await this._findUploadOf(native, uploadId);
    // Parts left by a completion whose clean-up failed have no upload object; they go too.
    if (upload === undefined || upload.key === key) {
      await this._dropParts(native, uploadId);
    }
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

  /** The folder of the part objects of every upload: under the prefix of the connection. */
  private _partsRoot(): string {
    return this.prefix === undefined ? PARTS : `${this.prefix}/${PARTS}`;
  }

  /** The full key of an object in the folder of an upload. */
  private _partKeyOf(uploadId: string, name: string): string {
    return `${this._partsRoot()}/${uploadId}/${name}`;
  }

  /** The name of a part object: its number, padded so the folder lists in order, and its tag. */
  private _partNameOf(partNumber: number, etag: string): string {
    return `${String(partNumber).padStart(5, '0')}-${etag}`;
  }

  /**
   * The upload of an id, for the full key it writes.
   * @throws {BucketReportedError} of `BucketInputError` for an id of something else, of
   * `BucketObjectNotFoundError` when the upload is gone (completed or aborted) or writes another key.
   */
  private async _uploadOf(native: Storage, key: string, uploadId: string): Promise<GcsUpload> {
    if (!UPLOAD_ID.test(uploadId)) {
      throw new BucketReportedError(BucketInputError, 'The upload id is not one of this driver');
    }
    const upload = await this._findUploadOf(native, uploadId);
    if (upload?.key !== key) {
      throw new BucketReportedError(BucketObjectNotFoundError, 'The upload is gone');
    }
    return upload;
  }

  /** The upload of an id; `undefined` when its object is gone. */
  private async _findUploadOf(native: Storage, uploadId: string): Promise<GcsUpload | undefined> {
    try {
      const [raw] = await this._bounded(() =>
        this._fileOf(native, this._partKeyOf(uploadId, UPLOAD_FILE)).download(),
      );
      return JSON.parse(raw.toString('utf8')) as GcsUpload;
    } catch (e) {
      if (this.fieldOf(e, 'code') === 404) {
        return undefined;
      }
      throw e;
    }
  }

  /** The objects in the folder of an upload: its parts, the upload and the composed steps. */
  private async _partFilesOf(native: Storage, uploadId: string): Promise<File[]> {
    const prefix = this._partKeyOf(uploadId, '');
    const found: File[] = [];
    let pageToken: string | undefined;
    do {
      // Page by page: the limit is one of a request, not of the whole folder.
      const [files, next] = await this._bounded(() =>
        native.bucket(this.bucketName).getFiles({
          prefix,
          autoPaginate: false,
          ...(pageToken === undefined ? {} : { pageToken }),
        }),
      );
      found.push(...files);
      pageToken = (next as { pageToken?: string } | null | undefined)?.pageToken;
    } while (pageToken !== undefined);
    return found;
  }

  /** Deletes the folder of an upload. */
  private async _dropParts(native: Storage, uploadId: string): Promise<void> {
    const files = await this._partFilesOf(native, uploadId);
    // The upload object first: a part written meanwhile finds the upload gone.
    const upload = this._partKeyOf(uploadId, UPLOAD_FILE);
    if (files.some((f) => f.name === upload)) {
      await this.deleteObjects(native, [upload]);
    }
    await this.deleteObjects(
      native,
      files.map((f) => f.name).filter((n) => n !== upload),
    );
  }

  /**
   * Composes part objects into the object of the key, in their order: 32 at a time, each step
   * into an object of the upload's folder that the next step starts with, the last one into the
   * key with the headers of the upload. Gives the entity tag of the object.
   */
  private async _compose(
    native: Storage,
    key: string,
    uploadId: string,
    names: readonly string[],
    start: BucketMultipartStart,
  ): Promise<string> {
    let sources = names.slice(0, COMPOSE_SOURCES);
    let rest = names.slice(COMPOSE_SOURCES);
    for (let step = 1; rest.length > 0; step++) {
      const target = this._partKeyOf(uploadId, `step-${String(step)}`);
      await this._composeInto(native, target, sources, { contentType: 'application/octet-stream' });
      sources = [target, ...rest.slice(0, COMPOSE_SOURCES - 1)];
      rest = rest.slice(COMPOSE_SOURCES - 1);
    }
    const metadata = await this._composeInto(native, key, sources, {
      contentType: start.contentType,
      ...(start.contentDisposition === undefined
        ? {}
        : { contentDisposition: start.contentDisposition }),
      ...(start.cacheControl === undefined ? {} : { cacheControl: start.cacheControl }),
      metadata: { ...start.metadata },
    });
    return metadata.etag ?? '';
  }

  /**
   * One compose request: the sources into the target with its headers. The library's `combine`
   * sends only the media type of the target, so the request is made here.
   */
  private async _composeInto(
    native: Storage,
    target: string,
    sources: readonly string[],
    destination: FileMetadata,
  ): Promise<FileMetadata> {
    const [answer] = await this._bounded(() =>
      this._fileOf(native, target).request({
        method: 'POST',
        uri: '/compose',
        json: { destination, sourceObjects: sources.map((name) => ({ name })) },
      }),
    );
    return answer as FileMetadata;
  }

  /** The limit of one request: `requestTimeoutMs`, else the `timeout` of `.native(...)`. */
  private _limitMs(): number {
    return this.requestTimeoutOf(this._library.timeout);
  }

  /**
   * Runs one call of the library within `_limitMs` (`0`: no limit). The library takes no signal
   * for it, so a call past the limit fails here while its request may still end on the storage.
   */
  private async _bounded<T>(call: () => Promise<T>): Promise<T> {
    const ms = this._limitMs();
    if (ms <= 0) {
      return call();
    }
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new BucketReportedError(BucketTimeoutError, `The call took more than ${String(ms)} ms`),
        );
      }, ms);
    });
    try {
      return await Promise.race([call(), expired]);
    } finally {
      clearTimeout(timer);
    }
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
      // On Node.js the library drops it (teeny-request 11 hands it to node-fetch, which has no such
      // option); there `_bounded`, `idleRead` and `idleWrite` are the limit.
      timeout: this._limitMs(),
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

  /**
   * Writes bytes in one request: `save` of the library, which takes no signal; with the caller's
   * signal through a write stream instead, which the signal destroys (its request is cut).
   */
  private async _save(
    file: File,
    bytes: Uint8Array,
    options: CreateWriteStreamOptions,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await this._bounded(() =>
      signal === undefined
        ? file.save(Buffer.from(bytes), options)
        : pipeline(Readable.from([Buffer.from(bytes)]), file.createWriteStream(options), {
            signal,
          }),
    );
  }

  /**
   * `save` of a create-only put, which the library sends again after a lost answer (its
   * precondition makes that safe): when the repeated request is refused and the object carries the
   * token of this put, the first one was stored, so the put is no conflict with itself. The same
   * bytes would not tell it: another writer may have stored them.
   */
  private async _saveNew(
    file: File,
    bytes: Uint8Array,
    options: CreateWriteStreamOptions & { readonly metadata: FileMetadata },
  ): Promise<void> {
    const token = randomUUID();
    const own = { ...options.metadata.metadata, [WRITE_TOKEN]: token };
    // The library asks a source function for the bytes once per request.
    let attempts = 0;
    const source = (): Readable => {
      attempts += 1;
      return Readable.from([Buffer.from(bytes)]);
    };
    try {
      await this._bounded(() =>
        file.save(source, { ...options, metadata: { ...options.metadata, metadata: own } }),
      );
    } catch (e) {
      if (attempts < 2 || this.fieldOf(e, 'code') !== 412) {
        throw e;
      }
      const found = await this._bounded(() => file.getMetadata()).catch(() => undefined);
      if (found?.[0].metadata?.[WRITE_TOKEN] !== token) {
        throw e;
      }
    }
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
        Object.entries(custom).flatMap(([k, v]) =>
          v === null || k === WRITE_TOKEN ? [] : [[k, String(v)]],
        ),
      ),
    };
  }
}
