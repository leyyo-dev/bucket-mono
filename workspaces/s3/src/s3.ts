import type { S3Client, S3ClientConfig } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { DeveloperError, logger, type HookSet } from '@leyyo/core';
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
  BucketTimeoutError,
  BucketStorageError,
  BucketUnavailableError,
  type BucketErrorClass,
  type BucketLinkRequest,
  type BucketListRequest,
  type BucketListResult,
  type BucketMultipartStart,
  type BucketPart,
  type BucketRead,
  type BucketObjectInfo,
  type BucketRange,
  type BucketSettings,
  type BucketWrite,
  type BucketHook,
  type BucketTransport,
} from '@leyyo/bucket';
import { awsCredentials } from '@leyyo/cloud-aws';
import { BucketS3Config, type BucketS3Options } from './config/s3.config.ts';
import { s3Sdk } from './s3-sdk.ts';

const log = logger.named('leyyo.bucket.BucketS3');

/**
 * The library's own options of `.native(...)`: the AWS SDK's client options (`requestHandler`,
 * `maxAttempts`, a credential provider, ...). The endpoint, the region, the access key and the path
 * style are the options'.
 */
export type BucketS3Native = Omit<
  S3ClientConfig,
  'endpoint' | 'region' | 'credentials' | 'forcePathStyle'
>;

/**
 * The setup of `BucketS3`: `.configure(...)`, `.native(...)` with the client options of the AWS
 * SDK, `.attach()`. Every vendor driver has its own, with the same native type.
 */
export class BucketS3Setup extends BucketSetup<
  BucketS3,
  BucketS3Options,
  BucketS3Options,
  BucketS3Native
> {}

/** The keys of the client's options that the options of the bucket set. */
const OWN_KEYS = ['endpoint', 'region', 'credentials', 'forcePathStyle'] as const;

/** Checksums only where the API needs them: what most S3-compatible storages take. */
const WHEN_REQUIRED = {
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
} as const satisfies Partial<S3ClientConfig>;

/** Error names of S3 and of the SDK. */
const NAMES: Readonly<Record<string, BucketErrorClass>> = {
  NoSuchKey: BucketObjectNotFoundError,
  NoSuchBucket: BucketNotFoundError,
  PreconditionFailed: BucketConflictError,
  ConditionalRequestConflict: BucketConflictError,
  InvalidRange: BucketRangeError,
  AccessDenied: BucketAuthenticationError,
  InvalidAccessKeyId: BucketAuthenticationError,
  SignatureDoesNotMatch: BucketAuthenticationError,
  ExpiredToken: BucketAuthenticationError,
  InvalidToken: BucketAuthenticationError,
  CredentialsProviderError: BucketAuthenticationError,
  // Throttling (S3, MinIO, Ceph and the other S3 storages): a 429 (2026-11-15).
  SlowDown: BucketQuotaError,
  SlowDownRead: BucketQuotaError,
  SlowDownWrite: BucketQuotaError,
  Throttling: BucketQuotaError,
  ThrottlingException: BucketQuotaError,
  TooManyRequestsException: BucketQuotaError,
  ServiceUnavailable: BucketQuotaError, // "reduce your request rate": busy, never down
  InternalError: BucketStorageError,
  RequestTimeout: BucketTimeoutError,
  TimeoutError: BucketTimeoutError,
  XMinioServerNotInitialized: BucketUnavailableError,
  // A multipart upload that was completed or aborted (2026-11-28).
  NoSuchUpload: BucketObjectNotFoundError,
};

/** Errors of a completion whose parts do not fit: a part not written, out of order, too small. */
const PART_NAMES: ReadonlySet<string> = new Set([
  'InvalidPart',
  'InvalidPartOrder',
  'EntityTooSmall',
]);

/** HTTP statuses of an S3 answer whose error has no known name. */
const STATUSES: Readonly<Record<number, BucketErrorClass>> = {
  401: BucketAuthenticationError,
  403: BucketAuthenticationError,
  404: BucketObjectNotFoundError,
  409: BucketConflictError,
  412: BucketConflictError,
  416: BucketRangeError,
  429: BucketQuotaError,
  // A server that answers is reached (dsr.10.1): its failures never take the connection down.
  500: BucketStorageError,
  502: BucketStorageError,
  503: BucketQuotaError,
  504: BucketTimeoutError,
};

const DELETE_BATCH = 1000;
/**
 * The metadata of a create-only put that tells the write from another one: a random text per call,
 * never given to callers, whose names have no `-`.
 */
const WRITE_TOKEN = 'leyyo-write';
/** The most bytes of metadata S3 takes, its names included. */
const MAX_METADATA_BYTES = 2048;

/**
 * A bucket on an S3 API, through the AWS SDK: the generic driver for an S3-compatible storage
 * that has no driver of its own, `BucketS3.create().configure(BUCKET_S3_CONFIG).attach()` reads
 * `BUCKET_S3_*`, `.configure({ name, endpoint, accessKeyId, secretAccessKey })` takes the options.
 * Every vendor driver extends it (`BucketAws`, `BucketMinio`, `BucketR2`, ...) and sets what its
 * storage needs: `preset`, `hasConditionalPut`, `isEndpointRequired`.
 *
 * A stream is uploaded in parts (`Upload` of `@aws-sdk/lib-storage`); bytes in one request. Its
 * multipart uploads are S3's own (`CreateMultipartUpload`, `UploadPart`,
 * `CompleteMultipartUpload`, `AbortMultipartUpload`) with S3's limits (`partLimits`). The
 * SDK is loaded when the bucket opens (`await import(...)`), so importing the driver loads none;
 * applications take it from `@leyyo/bucket-s3/sdk`.
 * `canOverwrite: false` is atomic (`If-None-Match: *`) for `put` where `hasConditionalPut` is true
 * and for `copy` where `hasConditionalCopy` is. Elsewhere the target is checked first, so two
 * writers at the same moment may both win; `isPutCreateAtomic` and `isCopyCreateAtomic` tell it and
 * the first such call warns.
 */
export class BucketS3<O extends BucketS3Options = BucketS3Options> extends BucketBase<S3Client, O> {
  private readonly _library: BucketS3Native;

  /** The setup of a bucket of the generic S3 driver. */
  static create(name?: string): BucketS3Setup {
    return new BucketS3Setup(
      name,
      (settings, n, library, hooks) =>
        new BucketS3<BucketS3Options>('s3', n, settings, library, hooks),
      BucketS3Config,
    );
  }

  /** Takes the driver (`s3`, or the vendor of a subclass), the name, the settings, the native and the own hooks. */
  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<O, O>,
    library: BucketS3Native | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(tech, name, settings, library, hooks);
    this._library = library ?? {};
  }

  /**
   * What the storage needs on top of the SDK's defaults; the options win over it. The generic
   * driver takes checksums only where the API needs them, and `us-east-1`.
   */
  protected get preset(): Partial<S3ClientConfig> {
    return { region: 'us-east-1', ...WHEN_REQUIRED };
  }

  /**
   * Whether the storage keeps `If-None-Match: *` on a put (tested, or documented by the vendor);
   * without it `put` with `canOverwrite: false` checks the target first. `false` for the generic
   * driver: its storage is not known.
   */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- the vendor drivers override it with a getter
  protected get hasConditionalPut(): boolean {
    return false;
  }

  /**
   * Whether the storage keeps `If-None-Match: *` on a copy (tested, or documented by the vendor);
   * without it `copy` with `canOverwrite: false` checks the target first.
   */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- the vendor drivers override it with a getter
  protected get hasConditionalCopy(): boolean {
    return false;
  }

  /**
   *
   */
  override get isPutCreateAtomic(): boolean {
    return this.hasConditionalPut;
  }

  /**
   *
   */
  override get isCopyCreateAtomic(): boolean {
    return this.hasConditionalCopy;
  }

  /** Whether the options need `endpoint`; only AWS has a default one. */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- BucketAws overrides it with a getter
  protected get isEndpointRequired(): boolean {
    return true;
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660); none
   * when the options give none (the provider's own `https` address).
   */
  protected override transportOf(options: O): readonly BucketTransport[] {
    return options.endpoint === undefined ? [] : [{ address: options.endpoint }];
  }

  /**
   * Creates the client: the preset, `.native(...)` over it, the options over both. Loads the SDK
   * (`@aws-sdk/client-s3`) on the first open.
   * @throws {DeveloperError} `leyyo.bucket.invalid-options` without the endpoint it needs.
   */
  protected async open(): Promise<S3Client> {
    const clientConfig = this._configOf();
    const { S3Client } = await s3Sdk.client();
    return new S3Client(clientConfig);
  }

  protected shut(native: S3Client): Promise<void> {
    native.destroy();
    return Promise.resolve();
  }

  protected async checkBucket(native: S3Client): Promise<void> {
    const { HeadBucketCommand } = await s3Sdk.client();
    try {
      await this._bounded((o) =>
        native.send(new HeadBucketCommand({ Bucket: this.bucketName }), o),
      );
    } catch (e) {
      // HeadBucket has no body, so a missing bucket is a bare 404.
      throw this._statusOf(e) === 404 ? new BucketReportedError(BucketNotFoundError) : e;
    }
  }

  protected async createBucket(native: S3Client): Promise<void> {
    try {
      await this.checkBucket(native);
      return;
    } catch (e) {
      if (!(e instanceof BucketReportedError)) {
        throw e;
      }
    }
    const { CreateBucketCommand } = await s3Sdk.client();
    try {
      await this._bounded((o) =>
        native.send(new CreateBucketCommand({ Bucket: this.bucketName }), o),
      );
    } catch (e) {
      if (this.fieldOf(e, 'name') !== 'BucketAlreadyOwnedByYou') {
        throw e;
      }
    }
  }

  protected async writeObject(native: S3Client, key: string, write: BucketWrite): Promise<string> {
    const params = {
      Bucket: this.bucketName,
      Key: key,
      ContentType: write.contentType,
      ...(write.contentDisposition === undefined
        ? {}
        : { ContentDisposition: write.contentDisposition }),
      ...(write.cacheControl === undefined ? {} : { CacheControl: write.cacheControl }),
      Metadata: { ...write.metadata },
    };
    // A storage that ignores If-None-Match would overwrite silently; the check covers it there.
    if (
      !write.canOverwrite &&
      !this.hasConditionalPut &&
      (await this.statObject(native, key)) !== undefined
    ) {
      throw new BucketReportedError(BucketConflictError);
    }
    if (!(write.body instanceof Uint8Array)) {
      const { Upload } = await s3Sdk.storage();
      const upload = new Upload({
        client: native,
        params: { ...params, Body: Readable.fromWeb(write.body) },
      });
      // The caller's signal stops the upload: its parts in flight and the upload on the storage.
      const { signal } = write;
      const onAbort = (): void => {
        void upload.abort().catch(() => undefined);
      };
      // Aborted while the target was checked or the SDK loaded: the listener would never hear it.
      signal?.throwIfAborted();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const done = await upload.done();
        return this.etagOf(done.ETag);
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    }
    const body = write.body;
    const token = write.canOverwrite ? undefined : this._tokenOf(write.metadata);
    const { PutObjectCommand } = await s3Sdk.client();
    try {
      const answer = await this._bounded(
        (o) =>
          native.send(
            new PutObjectCommand({
              ...params,
              Body: body,
              ...(write.canOverwrite ? {} : { IfNoneMatch: '*' }),
              ...(token === undefined
                ? {}
                : { Metadata: { ...params.Metadata, [WRITE_TOKEN]: token } }),
            }),
            o,
          ),
        write.signal,
      );
      return this.etagOf(answer.ETag);
    } catch (e) {
      const etag = token === undefined ? undefined : await this._ownEtag(native, key, e, token);
      if (etag === undefined) {
        throw e;
      }
      return etag;
    }
  }

  /** A new token of a put; none when the metadata leaves no room for it. */
  private _tokenOf(metadata: Readonly<Record<string, string>>): string | undefined {
    const token = randomUUID();
    const size = Object.entries({ ...metadata, [WRITE_TOKEN]: token }).reduce(
      (sum, [name, value]) => sum + name.length + value.length,
      0,
    );
    return size > MAX_METADATA_BYTES ? undefined : token;
  }

  /**
   * The entity tag of a create-only put refused with a 412 after the SDK sent it again, when the
   * object carries the token of this put: the storage took the first request and only its answer
   * was lost, so the write is no conflict with itself. The bytes would not tell it: two writers may
   * store the same ones, and only one of them wins. `undefined` for a first request (`attempts`).
   */
  private async _ownEtag(
    native: S3Client,
    key: string,
    e: unknown,
    token: string,
  ): Promise<string | undefined> {
    const attempts = this.fieldOf(this.fieldOf(e, '$metadata'), 'attempts');
    if (this._statusOf(e) !== 412 || typeof attempts !== 'number' || attempts < 2) {
      return undefined;
    }
    const { HeadObjectCommand } = await s3Sdk.client();
    const found = await this._bounded((o) =>
      native.send(new HeadObjectCommand({ Bucket: this.bucketName, Key: key }), o),
    ).catch(() => undefined);
    return found?.Metadata?.[WRITE_TOKEN] === token ? this.etagOf(found.ETag) : undefined;
  }

  protected async readObject(
    native: S3Client,
    key: string,
    range?: BucketRange,
  ): Promise<BucketRead> {
    // The limit ends with the headers: send gives the answer with them, and the body is
    // limited by the idle guards of the base, so a large download is never cut.
    const { GetObjectCommand } = await s3Sdk.client();
    const answer = await this._bounded((o) =>
      native.send(
        new GetObjectCommand({
          Bucket: this.bucketName,
          Key: key,
          ...(range === undefined
            ? {}
            : {
                Range: `bytes=${String(range.start)}-${range.end === undefined ? '' : String(range.end)}`,
              }),
        }),
        o,
      ),
    );
    const body = this._streamOf(answer.Body);
    if (body === undefined) {
      throw new BucketReportedError(BucketStorageError);
    }
    const total = /\/(\d+)$/.exec(answer.ContentRange ?? '')?.[1];
    return {
      info: this._infoOf(key, {
        ...answer,
        ContentLength: total === undefined ? answer.ContentLength : Number(total),
      }),
      body,
    };
  }

  /**
   * The body of a get as a web stream. The SDK gives a Node `Readable` on Node.js, converted with
   * `Readable.toWeb`, but a web `ReadableStream` (or a `Blob`) where it runs on the fetch handler
   * (edge runtimes, newer builds), taken as it is. Anything else is `undefined`.
   */
  private _streamOf(body: unknown): ReadableStream<Uint8Array> | undefined {
    if (body instanceof Readable) {
      return Readable.toWeb(body) as ReadableStream<Uint8Array>;
    }
    if (body instanceof ReadableStream) {
      return body as ReadableStream<Uint8Array>;
    }
    if (body instanceof Blob) {
      return body.stream();
    }
    return undefined;
  }

  protected async statObject(native: S3Client, key: string): Promise<BucketObjectInfo | undefined> {
    const { HeadObjectCommand } = await s3Sdk.client();
    try {
      const answer = await this._bounded((o) =>
        native.send(new HeadObjectCommand({ Bucket: this.bucketName, Key: key }), o),
      );
      return this._infoOf(key, answer);
    } catch (e) {
      if (this._statusOf(e) === 404) {
        return undefined;
      }
      throw e;
    }
  }

  protected async listObjects(
    native: S3Client,
    request: BucketListRequest,
  ): Promise<BucketListResult> {
    const { ListObjectsV2Command } = await s3Sdk.client();
    const answer = await this._bounded((o) =>
      native.send(
        new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: request.prefix,
          MaxKeys: request.limit,
          ...(request.delimiter === undefined ? {} : { Delimiter: request.delimiter }),
          ...(request.cursor === undefined ? {} : { ContinuationToken: request.cursor }),
        }),
        o,
      ),
    );
    return {
      items: (answer.Contents ?? []).map((c) => ({
        key: c.Key ?? '',
        size: c.Size ?? 0,
        etag: this.etagOf(c.ETag),
        lastModified: c.LastModified ?? new Date(0),
      })),
      prefixes: (answer.CommonPrefixes ?? []).flatMap((p) =>
        p.Prefix === undefined ? [] : [p.Prefix],
      ),
      ...(answer.IsTruncated === true && answer.NextContinuationToken !== undefined
        ? { cursor: answer.NextContinuationToken }
        : {}),
    };
  }

  protected async copyObject(
    native: S3Client,
    from: string,
    to: string,
    canOverwrite: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    if (
      !canOverwrite &&
      !this.hasConditionalCopy &&
      (await this.statObject(native, to)) !== undefined
    ) {
      throw new BucketReportedError(BucketConflictError);
    }
    const { CopyObjectCommand } = await s3Sdk.client();
    // A copy takes the metadata of its source, so it has no token of its own: one refused after a
    // lost answer stays a conflict.
    const answer = await this._bounded(
      (o) =>
        native.send(
          new CopyObjectCommand({
            Bucket: this.bucketName,
            Key: to,
            CopySource: `${this.bucketName}/${from.split('/').map(encodeURIComponent).join('/')}`,
            MetadataDirective: 'COPY',
            ...(canOverwrite ? {} : { IfNoneMatch: '*' }),
          }),
          o,
        ),
      signal,
    );
    return this.etagOf(answer.CopyObjectResult?.ETag);
  }

  protected async deleteObjects(native: S3Client, keys: readonly string[]): Promise<void> {
    const { DeleteObjectsCommand } = await s3Sdk.client();
    for (let index = 0; index < keys.length; index += DELETE_BATCH) {
      const batch = keys.slice(index, index + DELETE_BATCH);
      const answer = await this._bounded((o) =>
        native.send(
          new DeleteObjectsCommand({
            Bucket: this.bucketName,
            Delete: { Objects: batch.map((k) => ({ Key: k })), Quiet: true },
          }),
          o,
        ),
      );
      const failed = answer.Errors?.find((f) => f.Code !== 'NoSuchKey');
      if (failed !== undefined) {
        throw new BucketReportedError(NAMES[failed.Code ?? ''] ?? BucketStorageError, undefined, {
          $sensitive: { detail: failed.Message },
        });
      }
    }
  }

  protected async signLink(
    native: S3Client,
    key: string,
    request: BucketLinkRequest,
  ): Promise<string> {
    const { GetObjectCommand, PutObjectCommand } = await s3Sdk.client();
    const { getSignedUrl } = await s3Sdk.presigner();
    const command =
      request.method === 'put'
        ? new PutObjectCommand({
            Bucket: this.bucketName,
            Key: key,
            ...(request.contentType === undefined ? {} : { ContentType: request.contentType }),
            ...(request.contentLengthBytes === undefined
              ? {}
              : { ContentLength: request.contentLengthBytes }),
          })
        : new GetObjectCommand({
            Bucket: this.bucketName,
            Key: key,
            ...(request.contentDisposition === undefined
              ? {}
              : { ResponseContentDisposition: request.contentDisposition }),
          });
    // The SDK leaves Content-Type and Content-Length out of the signed headers unless told;
    // signed, an upload of another media type or size is refused, so the holder of a put link
    // cannot upload HTML or SVG, nor more bytes than it declared.
    const signed = [
      'content-type',
      ...(request.contentLengthBytes === undefined ? [] : ['content-length']),
    ];
    return getSignedUrl(native, command, {
      expiresIn: request.expiresInSeconds,
      ...(request.method === 'put' ? { signableHeaders: new Set(signed) } : {}),
    });
  }

  /**
   *
   */
  override get hasMultipart(): boolean {
    return true;
  }

  protected override async startParts(
    native: S3Client,
    key: string,
    start: BucketMultipartStart,
  ): Promise<string> {
    const { CreateMultipartUploadCommand } = await s3Sdk.client();
    const answer = await this._bounded((o) =>
      native.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucketName,
          Key: key,
          ContentType: start.contentType,
          ...(start.contentDisposition === undefined
            ? {}
            : { ContentDisposition: start.contentDisposition }),
          ...(start.cacheControl === undefined ? {} : { CacheControl: start.cacheControl }),
          Metadata: { ...start.metadata },
        }),
        o,
      ),
    );
    if (answer.UploadId === undefined || answer.UploadId === '') {
      throw new BucketReportedError(BucketStorageError, 'The storage gave no upload id');
    }
    return answer.UploadId;
  }

  protected override async writePart(
    native: S3Client,
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<string> {
    const { UploadPartCommand } = await s3Sdk.client();
    const answer = await this._bounded(
      (o) =>
        native.send(
          new UploadPartCommand({
            Bucket: this.bucketName,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: bytes,
            ContentLength: bytes.byteLength,
          }),
          o,
        ),
      signal,
    );
    return this.etagOf(answer.ETag);
  }

  protected override async completeParts(
    native: S3Client,
    key: string,
    uploadId: string,
    parts: readonly BucketPart[],
    signal?: AbortSignal,
  ): Promise<string> {
    const { CompleteMultipartUploadCommand } = await s3Sdk.client();
    try {
      const answer = await this._bounded(
        (o) =>
          native.send(
            new CompleteMultipartUploadCommand({
              Bucket: this.bucketName,
              Key: key,
              UploadId: uploadId,
              // The entity tags as S3 gave them, in quotes.
              MultipartUpload: {
                Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: `"${p.etag}"` })),
              },
            }),
            o,
          ),
        signal,
      );
      return this.etagOf(answer.ETag);
    } catch (e) {
      const name = this.fieldOf(e, 'name');
      if (typeof name === 'string' && PART_NAMES.has(name)) {
        throw this.partFailure(key);
      }
      throw name === 'InternalError' && (await this._isGone(native, key, uploadId, signal))
        ? BucketReportedError.of(BucketObjectNotFoundError, 'The multipart upload is gone', e)
        : e;
    }
  }

  /**
   * Whether a multipart upload is gone, asked after a completion failed with `InternalError`: the
   * Ceph Object Gateway answers the completion of an upload that was aborted with a 500
   * `InternalError` ("This multipart completion is already in progress", seen on ly-ceph,
   * 2026-12-23), the answer it also gives while another completion holds the upload, where S3
   * answers `NoSuchUpload`. `ListParts` tells the two apart: a 404 (`NoSuchUpload`, `NoSuchKey` on
   * Ceph) is an upload that is gone. Any other answer, a failure of the question included, leaves
   * the failure of the completion as it came.
   */
  private async _isGone(
    native: S3Client,
    key: string,
    uploadId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { ListPartsCommand } = await s3Sdk.client();
    try {
      await this._bounded(
        (o) =>
          native.send(
            new ListPartsCommand({
              Bucket: this.bucketName,
              Key: key,
              UploadId: uploadId,
              MaxParts: 1,
            }),
            o,
          ),
        signal,
      );
      return false;
    } catch (e) {
      return this.errorClassOf(e) === BucketObjectNotFoundError;
    }
  }

  protected override async abortParts(
    native: S3Client,
    key: string,
    uploadId: string,
  ): Promise<void> {
    const { AbortMultipartUploadCommand } = await s3Sdk.client();
    try {
      await this._bounded((o) =>
        native.send(
          new AbortMultipartUploadCommand({
            Bucket: this.bucketName,
            Key: key,
            UploadId: uploadId,
          }),
          o,
        ),
      );
    } catch (e) {
      // An upload that is gone (completed, aborted, removed by a lifecycle rule) is not an error.
      if (this.errorClassOf(e) !== BucketObjectNotFoundError) {
        throw e;
      }
    }
  }

  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    const name = this.fieldOf(e, 'name');
    const byName = typeof name === 'string' ? NAMES[name] : undefined;
    if (byName !== undefined) {
      return byName;
    }
    const status = this._statusOf(e);
    if (status !== undefined) {
      return STATUSES[status];
    }
    return this.isNetworkCode(this.fieldOf(e, 'code')) ? BucketUnavailableError : undefined;
  }

  /**
   * The client config: the preset, `.native(...)` over it, the options over both.
   * @throws {DeveloperError} `leyyo.bucket.invalid-options` without the endpoint it needs;
   * `leyyo.cloud.aws.*` when the credential options don't fit together (half a key pair, ...).
   */
  private _configOf(): S3ClientConfig {
    const options = this.resolved();
    const { endpoint, region, forcePathStyle, requestTimeoutMs } = options;
    const ms = this.requestTimeoutOf();
    if (this.isEndpointRequired && (endpoint === undefined || endpoint === '')) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-options',
        'An S3-compatible storage needs its endpoint',
        {
          connection: this.name,
          option: 'endpoint',
          driver: this.tech,
          hint: `Only AWS S3 is found by its region; the ${this.tech} storage is reached at its own endpoint.`,
          fix: `Give the endpoint of the storage: the _ENDPOINT key of the driver's config (BUCKET_${this.tech.toUpperCase()}_ENDPOINT), or .configure({ ..., endpoint }) in code.`,
        },
      );
    }
    this.warnOverridden(this._library, OWN_KEYS);
    if (requestTimeoutMs !== undefined && this._library.requestHandler !== undefined) {
      log.warn('The requestHandler of .native(...) is replaced by requestTimeoutMs', {
        bucket: this.name,
      });
    }
    // The keys of every S3 driver; bucket-aws adds a profile, a role and a web identity. Without
    // them the SDK's default chain.
    const credentials = awsCredentials.sdkProviderOf(options);
    return {
      ...this.preset,
      ...this._library,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(region === undefined ? {} : { region }),
      ...(forcePathStyle === undefined ? {} : { forcePathStyle }),
      ...(credentials === undefined ? {} : { credentials }),
      // The handler's requestTimeout only logs unless told to throw, and it would limit a whole
      // upload; the limit is on a socket that stays idle (a stalled storage) and on the connect.
      ...(requestTimeoutMs === undefined && this._library.requestHandler !== undefined
        ? {}
        : { requestHandler: { connectionTimeout: ms, socketTimeout: ms } }),
    };
  }

  /**
   * Runs one call of the SDK within the call limit (`requestTimeoutMs`, `dsr.10.3`): the socket
   * and connect timeouts of the handler only stop a storage that goes silent, never one that
   * trickles bytes. At the limit the call is aborted (its request destroyed) and fails with
   * `BucketTimeoutError`; the connection stays up. `0` runs it without a limit. Each call has its
   * own controller and the timer is cleared when it settles, so nothing waits on a settled call
   * (the handler removes its abort listener when the request closes). The caller's `signal`, when
   * given, aborts the request too; the base then rejects with its reason.
   */
  private async _bounded<T>(
    call: (options: { abortSignal?: AbortSignal }) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const ms = this.requestTimeoutOf();
    if (ms <= 0) {
      return call(signal === undefined ? {} : { abortSignal: signal });
    }
    // Only the timer aborts the controller, so an aborted controller is the limit.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, ms);
    try {
      return await call({
        abortSignal:
          signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]),
      });
    } catch (e) {
      throw controller.signal.aborted
        ? BucketReportedError.of(BucketTimeoutError, `The call took more than ${String(ms)} ms`, e)
        : e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** What the storage knows of an object, from a head or get answer. */
  private _infoOf(
    key: string,
    answer: {
      ContentLength?: number | undefined;
      ETag?: string | undefined;
      LastModified?: Date | undefined;
      ContentType?: string | undefined;
      ContentDisposition?: string | undefined;
      CacheControl?: string | undefined;
      Metadata?: Record<string, string> | undefined;
    },
  ): BucketObjectInfo {
    return {
      key,
      size: answer.ContentLength ?? 0,
      etag: this.etagOf(answer.ETag),
      lastModified: answer.LastModified ?? new Date(0),
      contentType: answer.ContentType ?? 'application/octet-stream',
      ...(answer.ContentDisposition === undefined
        ? {}
        : { contentDisposition: answer.ContentDisposition }),
      ...(answer.CacheControl === undefined ? {} : { cacheControl: answer.CacheControl }),
      metadata: Object.fromEntries(
        Object.entries(answer.Metadata ?? {}).filter(([k]) => k !== WRITE_TOKEN),
      ),
    };
  }

  /** The HTTP status of an SDK error. */
  private _statusOf(e: unknown): number | undefined {
    if (typeof e !== 'object' || e === null || !('$metadata' in e)) {
      return undefined;
    }
    const metadata = e.$metadata as { httpStatusCode?: number } | undefined;
    return metadata?.httpStatusCode;
  }
}
