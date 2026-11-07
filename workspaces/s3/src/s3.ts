import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { DeveloperError, logger } from '@leyyo/core';
import {
  Bucket,
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketRangeError,
  BucketSetup,
  BucketStorageError,
  BucketUnavailableError,
  type BucketErrorClass,
  type BucketLinkRequest,
  type BucketListRequest,
  type BucketListResult,
  type BucketObject,
  type BucketObjectInfo,
  type BucketRange,
  type BucketSetupOptions,
  type BucketWrite,
} from '@leyyo/bucket';
import { S3VendorItems, type S3Vendor } from './s3-vendor.ts';

/** Options an S3 setup collects, by setup method. */
export interface S3SetupOptions extends BucketSetupOptions {
  readonly s3?: S3ClientConfig;
  readonly vendor?: S3Vendor;
}

/**
 * The setup of `S3Bucket`: `.bucket(...)`, `.s3(...)`, `.vendor(...)` (optional), `.attach()`.
 */
export class S3Setup extends BucketSetup<S3Bucket, S3SetupOptions> {
  protected override readonly requiredMethods: readonly (keyof S3SetupOptions)[] = ['bucket', 's3'];

  /**
   * The options of the AWS SDK's `S3Client` as they are: `endpoint`, `region`, `credentials`,
   * `forcePathStyle`, ... Without `credentials` the SDK's default chain is used (environment,
   * profile, instance role). What `.s3(...)` sets wins over the preset of `.vendor(...)`.
   */
  s3(options: S3ClientConfig): this {
    return this.set('s3', options);
  }

  /**
   * The storage behind the S3 API; its preset fills what `.s3(...)` leaves out: path-style
   * addresses, the region the storage expects and checksums only where the API needs them (the
   * SDK's default CRC32 checksums break several S3-compatible storages). `aws` by default; every
   * other vendor needs `endpoint` in `.s3(...)`.
   * @throws {DeveloperError} `leyyo.bucket.invalid-options` for an unknown vendor.
   */
  vendor(vendor: S3Vendor): this {
    if (!(S3VendorItems as readonly string[]).includes(vendor)) {
      throw new DeveloperError('leyyo.bucket.invalid-options', 'Unknown S3 vendor', {
        option: 'vendor',
        vendor,
      });
    }
    return this.set('vendor', vendor);
  }
}

/** Checksums only where the API needs them. */
const WHEN_REQUIRED = {
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
} as const satisfies Partial<S3ClientConfig>;

/**
 * The vendors known to keep `If-None-Match: *` on a put (tested, or documented by the vendor);
 * Garage ignores it, the others are not known.
 */
const CONDITIONAL_PUT: ReadonlySet<S3Vendor> = new Set<S3Vendor>([
  'aws',
  'minio',
  'seaweedfs',
  'r2',
]);

/** What each vendor needs on top of the SDK's defaults. */
const PRESETS: Readonly<Record<S3Vendor, Partial<S3ClientConfig>>> = {
  aws: {},
  minio: { forcePathStyle: true, region: 'us-east-1' },
  ceph: { forcePathStyle: true, region: 'us-east-1', ...WHEN_REQUIRED },
  garage: { forcePathStyle: true, region: 'garage', ...WHEN_REQUIRED },
  seaweedfs: { forcePathStyle: true, region: 'us-east-1', ...WHEN_REQUIRED },
  r2: { region: 'auto', ...WHEN_REQUIRED },
  b2: { ...WHEN_REQUIRED },
  wasabi: { ...WHEN_REQUIRED },
  spaces: { ...WHEN_REQUIRED },
};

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
  SlowDown: BucketUnavailableError,
  ServiceUnavailable: BucketUnavailableError,
  InternalError: BucketUnavailableError,
  RequestTimeout: BucketUnavailableError,
  TimeoutError: BucketUnavailableError,
  XMinioServerNotInitialized: BucketUnavailableError,
};

/** HTTP statuses of an S3 answer whose error has no known name. */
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
class S3Failure extends Error {
  readonly kind: BucketErrorClass;

  constructor(kind: BucketErrorClass) {
    super(kind.name);
    this.kind = kind;
  }
}

const DELETE_BATCH = 1000;

/**
 * A bucket of AWS S3 or of any S3-compatible storage, through the AWS SDK:
 * `S3Bucket.create('avatars').bucket({ name: 'prod-avatars' }).s3({ endpoint, credentials }).vendor('minio').attach()`.
 * A stream is uploaded in parts (`Upload` of `@aws-sdk/lib-storage`); bytes in one request.
 * `copy` with `canOverwrite: false` checks the target first, so two copies at the same moment may
 * both win; `put` with it is atomic (`If-None-Match: *`) on AWS, MinIO, SeaweedFS and R2, and
 * checks the target first on the other vendors.
 */
export class S3Bucket extends Bucket<S3Client> {
  private readonly _config: S3ClientConfig;
  private readonly _vendor: S3Vendor;

  /** The setup of an S3 bucket. */
  static create(name?: string): S3Setup {
    return new S3Setup(name, (o, n) => new S3Bucket(n, o));
  }

  protected constructor(name: string | undefined, options: Readonly<S3SetupOptions>) {
    super('s3', name, options.bucket);
    this._vendor = options.vendor ?? 'aws';
    // attach() checks that .s3(...) was called.
    const own = options.s3 ?? {};
    if (this._vendor !== 'aws' && own.endpoint === undefined) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-options',
        'An S3-compatible vendor needs endpoint in .s3(...)',
        { bucket: this.name, option: 'endpoint', vendor: this._vendor },
      );
    }
    this._config = this._configOf(own);
  }

  /** The storage behind the S3 API. */
  get vendor(): S3Vendor {
    return this._vendor;
  }

  protected open(): Promise<S3Client> {
    return Promise.resolve(new S3Client(this._config));
  }

  protected shut(native: S3Client): Promise<void> {
    native.destroy();
    return Promise.resolve();
  }

  protected async checkBucket(native: S3Client): Promise<void> {
    try {
      await native.send(new HeadBucketCommand({ Bucket: this.bucketName }));
    } catch (e) {
      // HeadBucket has no body, so a missing bucket is a bare 404.
      throw this._statusOf(e) === 404 ? new S3Failure(BucketNotFoundError) : e;
    }
  }

  protected async createBucket(native: S3Client): Promise<void> {
    try {
      await this.checkBucket(native);
      return;
    } catch (e) {
      if (!(e instanceof S3Failure)) {
        throw e;
      }
    }
    try {
      await native.send(new CreateBucketCommand({ Bucket: this.bucketName }));
    } catch (e) {
      if (this._nameOf(e) !== 'BucketAlreadyOwnedByYou') {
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
      !CONDITIONAL_PUT.has(this._vendor) &&
      (await this.statObject(native, key)) !== undefined
    ) {
      throw new S3Failure(BucketConflictError);
    }
    if (write.body instanceof Readable) {
      const upload = new Upload({ client: native, params: { ...params, Body: write.body } });
      const done = await upload.done();
      return this._tagOf(done.ETag);
    }
    const answer = await native.send(
      new PutObjectCommand({
        ...params,
        Body: write.body,
        ...(write.canOverwrite ? {} : { IfNoneMatch: '*' }),
      }),
    );
    return this._tagOf(answer.ETag);
  }

  protected async readObject(
    native: S3Client,
    key: string,
    range?: BucketRange,
  ): Promise<BucketObject> {
    const answer = await native.send(
      new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        ...(range === undefined
          ? {}
          : {
              Range: `bytes=${String(range.start)}-${range.end === undefined ? '' : String(range.end)}`,
            }),
      }),
    );
    if (!(answer.Body instanceof Readable)) {
      throw new S3Failure(BucketStorageError);
    }
    const total = /\/(\d+)$/.exec(answer.ContentRange ?? '')?.[1];
    return {
      info: this._infoOf(key, {
        ...answer,
        ContentLength: total === undefined ? answer.ContentLength : Number(total),
      }),
      body: answer.Body,
    };
  }

  protected async statObject(native: S3Client, key: string): Promise<BucketObjectInfo | undefined> {
    try {
      const answer = await native.send(
        new HeadObjectCommand({ Bucket: this.bucketName, Key: key }),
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
    const answer = await native.send(
      new ListObjectsV2Command({
        Bucket: this.bucketName,
        Prefix: request.prefix,
        MaxKeys: request.limit,
        ...(request.delimiter === undefined ? {} : { Delimiter: request.delimiter }),
        ...(request.cursor === undefined ? {} : { ContinuationToken: request.cursor }),
      }),
    );
    return {
      items: (answer.Contents ?? []).map((c) => ({
        key: c.Key ?? '',
        size: c.Size ?? 0,
        etag: this._tagOf(c.ETag),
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
  ): Promise<string> {
    if (!canOverwrite && (await this.statObject(native, to)) !== undefined) {
      throw new S3Failure(BucketConflictError);
    }
    const answer = await native.send(
      new CopyObjectCommand({
        Bucket: this.bucketName,
        Key: to,
        CopySource: `${this.bucketName}/${from.split('/').map(encodeURIComponent).join('/')}`,
        MetadataDirective: 'COPY',
      }),
    );
    return this._tagOf(answer.CopyObjectResult?.ETag);
  }

  protected async deleteObjects(native: S3Client, keys: readonly string[]): Promise<void> {
    for (let index = 0; index < keys.length; index += DELETE_BATCH) {
      const answer = await native.send(
        new DeleteObjectsCommand({
          Bucket: this.bucketName,
          Delete: {
            Objects: keys.slice(index, index + DELETE_BATCH).map((k) => ({ Key: k })),
            Quiet: true,
          },
        }),
      );
      const failed = answer.Errors?.find((f) => f.Code !== 'NoSuchKey');
      if (failed !== undefined) {
        throw Object.assign(new S3Failure(NAMES[failed.Code ?? ''] ?? BucketStorageError), {
          detail: failed.Message,
        });
      }
    }
  }

  protected signLink(native: S3Client, key: string, request: BucketLinkRequest): Promise<string> {
    const command =
      request.method === 'put'
        ? new PutObjectCommand({
            Bucket: this.bucketName,
            Key: key,
            ...(request.contentType === undefined ? {} : { ContentType: request.contentType }),
          })
        : new GetObjectCommand({
            Bucket: this.bucketName,
            Key: key,
            ...(request.contentDisposition === undefined
              ? {}
              : { ResponseContentDisposition: request.contentDisposition }),
          });
    return getSignedUrl(native, command, { expiresIn: request.expiresInSeconds });
  }

  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    if (e instanceof S3Failure) {
      return e.kind;
    }
    const byName = NAMES[this._nameOf(e) ?? ''];
    if (byName !== undefined) {
      return byName;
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

  /** The client config: the preset, `.s3(...)` over it, the timeout of `.bucket(...)` over both. */
  private _configOf(own: S3ClientConfig): S3ClientConfig {
    const timeout = this.options.requestTimeoutMs;
    if (timeout !== undefined && own.requestHandler !== undefined) {
      logger.named(this).warn('The requestHandler of .s3(...) is replaced by requestTimeoutMs', {
        bucket: this.name,
      });
    }
    return {
      ...PRESETS[this._vendor],
      ...own,
      ...(timeout === undefined ? {} : { requestHandler: { requestTimeout: timeout } }),
    };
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
      etag: this._tagOf(answer.ETag),
      lastModified: answer.LastModified ?? new Date(0),
      contentType: answer.ContentType ?? 'application/octet-stream',
      ...(answer.ContentDisposition === undefined
        ? {}
        : { contentDisposition: answer.ContentDisposition }),
      ...(answer.CacheControl === undefined ? {} : { cacheControl: answer.CacheControl }),
      metadata: { ...answer.Metadata },
    };
  }

  /** An entity tag without quotes. */
  private _tagOf(etag: string | undefined): string {
    return (etag ?? '').replaceAll('"', '');
  }

  /** The name of an SDK error. */
  private _nameOf(e: unknown): string | undefined {
    return typeof e === 'object' && e !== null && 'name' in e && typeof e.name === 'string'
      ? e.name
      : undefined;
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
