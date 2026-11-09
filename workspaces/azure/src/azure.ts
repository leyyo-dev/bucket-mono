import { Readable } from 'node:stream';
import { DefaultAzureCredential } from '@azure/identity';
import {
  AnonymousCredential,
  BlobSASPermissions,
  BlobServiceClient,
  generateBlobSASQueryParameters,
  StorageSharedKeyCredential,
  type BlobClient,
  type BlobGenerateSasUrlOptions,
  type BlobItem,
  type BlockBlobUploadOptions,
  type ListBlobsFlatSegmentResponse,
  type ListBlobsHierarchySegmentResponse,
  type StoragePipelineOptions,
} from '@azure/storage-blob';
import { DeveloperError, logger, type HookSet } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketBase,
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
  type BucketSettings,
  type BucketWrite,
  type BucketHook,
} from '@leyyo/bucket';
import {
  BucketAzureConfig,
  type BucketAzureConf,
  type BucketAzureOptions,
} from './config/azure.config.ts';

/**
 * The library's own options of `.native(...)`: the pipeline options of the client (retries,
 * proxy, user agent, ...). The account and its credential are the options'.
 */
export type BucketAzureNative = StoragePipelineOptions;

/**
 * The setup of `BucketAzure`: `.configure(...)`, `.native(...)` with the pipeline options of the
 * client, `.attach()`.
 */
export class BucketAzureSetup extends BucketSetup<
  BucketAzure,
  BucketAzureOptions,
  BucketAzureConf,
  BucketAzureNative
> {}

/** Error codes of the Blob service and names of the libraries. */
const NAMES: Readonly<Record<string, BucketErrorClass>> = {
  BlobNotFound: BucketObjectNotFoundError,
  CannotVerifyCopySource: BucketObjectNotFoundError,
  ContainerNotFound: BucketNotFoundError,
  BlobAlreadyExists: BucketConflictError,
  ConditionNotMet: BucketConflictError,
  TargetConditionNotMet: BucketConflictError,
  InvalidRange: BucketRangeError,
  AuthenticationFailed: BucketAuthenticationError,
  AuthorizationFailure: BucketAuthenticationError,
  AuthorizationPermissionMismatch: BucketAuthenticationError,
  InsufficientAccountPermissions: BucketAuthenticationError,
  CredentialUnavailableError: BucketAuthenticationError,
  AuthenticationRequiredError: BucketAuthenticationError,
  ServerBusy: BucketUnavailableError,
  OperationTimedOut: BucketUnavailableError,
  InternalError: BucketUnavailableError,
  REQUEST_SEND_ERROR: BucketUnavailableError,
};

/** HTTP statuses of an answer whose error has no known code. */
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
class AzureFailure extends Error {
  readonly kind: BucketErrorClass;

  constructor(kind: BucketErrorClass) {
    super(kind.name);
    this.kind = kind;
  }
}

/** Only a blob that does not exist yet. */
const CREATE_ONLY = { conditions: { ifNoneMatch: '*' } } as const;
const DELETE_BATCH = 100;
const STREAM_BUFFER_BYTES = 8 * 1024 * 1024;
const STREAM_CONCURRENCY = 4;
/** How far back a user delegation link starts, for clocks that differ. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * A container of Azure Blob Storage through `@azure/storage-blob`:
 * `BucketAzure.create().configure(BUCKET_AZURE_CONFIG).attach()` reads `BUCKET_AZURE_*`,
 * `.configure({ name, url, credential })` takes the options.
 * The bucket name is the container's. Objects are block blobs; a stream is uploaded in blocks.
 * `canOverwrite: false` is atomic (`If-None-Match: *`), for `put` and `copy`. Links are SAS URLs:
 * signed with the account key when the client has one (a connection string with a key, or a
 * `StorageSharedKeyCredential`), otherwise with a user delegation key (the identity needs
 * `Storage Blob Delegator`). A `put` link needs the `x-ms-blob-type: BlockBlob` header on the
 * upload, and Azure does not hold it to the given media type.
 */
export class BucketAzure extends BucketBase<
  BlobServiceClient,
  BucketAzureOptions,
  BucketAzureConf
> {
  private readonly _library: BucketAzureNative;

  /** The setup of an Azure bucket. */
  static create(name?: string): BucketAzureSetup {
    return new BucketAzureSetup(
      name,
      (settings, n, library, hooks) => new BucketAzure(n, settings, library, hooks),
      BucketAzureConfig,
    );
  }

  protected constructor(
    name: string,
    settings: BucketSettings<BucketAzureOptions, BucketAzureConf>,
    library: BucketAzureNative | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super('azure', name, settings, library, hooks);
    this._library = library ?? {};
  }

  /**
   * Creates the service client from the connection string, or from the URL and its credential.
   * @throws {DeveloperError} `leyyo.bucket.azure.missing-account` without either.
   */
  protected open(): Promise<BlobServiceClient> {
    const pipeline = this._pipelineOf();
    const account = this._account();
    if (account.connectionString !== undefined) {
      return Promise.resolve(
        BlobServiceClient.fromConnectionString(account.connectionString, pipeline),
      );
    }
    const { url, credential } = account;
    return Promise.resolve(
      new BlobServiceClient(
        url,
        credential ??
          (this._hasSas(url) ? new AnonymousCredential() : new DefaultAzureCredential()),
        pipeline,
      ),
    );
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected async checkBucket(native: BlobServiceClient): Promise<void> {
    if (!(await native.getContainerClient(this.bucketName).exists())) {
      throw new AzureFailure(BucketNotFoundError);
    }
  }

  protected async createBucket(native: BlobServiceClient): Promise<void> {
    await native.getContainerClient(this.bucketName).createIfNotExists();
  }

  protected async writeObject(
    native: BlobServiceClient,
    key: string,
    write: BucketWrite,
  ): Promise<string> {
    const blob = this._blobOf(native, key).getBlockBlobClient();
    const options: BlockBlobUploadOptions = {
      blobHTTPHeaders: {
        blobContentType: write.contentType,
        ...(write.contentDisposition === undefined
          ? {}
          : { blobContentDisposition: write.contentDisposition }),
        ...(write.cacheControl === undefined ? {} : { blobCacheControl: write.cacheControl }),
      },
      metadata: { ...write.metadata },
      ...(write.canOverwrite ? {} : CREATE_ONLY),
    };
    const answer =
      write.body instanceof Readable
        ? await blob.uploadStream(write.body, STREAM_BUFFER_BYTES, STREAM_CONCURRENCY, options)
        : await blob.upload(write.body, write.body.byteLength, options);
    return this._tagOf(answer.etag);
  }

  protected async readObject(
    native: BlobServiceClient,
    key: string,
    range?: BucketRange,
  ): Promise<BucketObject> {
    const answer = await this._blobOf(native, key).download(
      range?.start ?? 0,
      range?.end === undefined ? undefined : range.end - range.start + 1,
    );
    const body = answer.readableStreamBody;
    if (!(body instanceof Readable)) {
      throw new AzureFailure(BucketStorageError);
    }
    const total = /\/(\d+)$/.exec(answer.contentRange ?? '')?.[1];
    return {
      info: this._infoOf(key, {
        ...answer,
        contentLength: total === undefined ? answer.contentLength : Number(total),
      }),
      body,
    };
  }

  protected async statObject(
    native: BlobServiceClient,
    key: string,
  ): Promise<BucketObjectInfo | undefined> {
    try {
      return this._infoOf(key, await this._blobOf(native, key).getProperties());
    } catch (e) {
      if (this._statusOf(e) === 404) {
        return undefined;
      }
      throw e;
    }
  }

  protected async listObjects(
    native: BlobServiceClient,
    request: BucketListRequest,
  ): Promise<BucketListResult> {
    const container = native.getContainerClient(this.bucketName);
    const settings = {
      maxPageSize: request.limit,
      ...(request.cursor === undefined ? {} : { continuationToken: request.cursor }),
    };
    let page: { blobs: readonly BlobItem[]; prefixes: string[]; token?: string | undefined };
    if (request.delimiter === undefined) {
      const flat = (
        await container.listBlobsFlat({ prefix: request.prefix }).byPage(settings).next()
      ).value as ListBlobsFlatSegmentResponse | undefined;
      page = { blobs: flat?.segment.blobItems ?? [], prefixes: [], token: flat?.continuationToken };
    } else {
      const tree = (
        await container
          .listBlobsByHierarchy(request.delimiter, { prefix: request.prefix })
          .byPage(settings)
          .next()
      ).value as ListBlobsHierarchySegmentResponse | undefined;
      page = {
        blobs: tree?.segment.blobItems ?? [],
        prefixes: (tree?.segment.blobPrefixes ?? []).map((p) => p.name),
        token: tree?.continuationToken,
      };
    }
    return {
      items: page.blobs.map((i) => ({
        key: i.name,
        size: i.properties.contentLength ?? 0,
        etag: this._tagOf(i.properties.etag),
        lastModified: i.properties.lastModified,
      })),
      prefixes: page.prefixes,
      ...(page.token === undefined || page.token === '' ? {} : { cursor: page.token }),
    };
  }

  protected async copyObject(
    native: BlobServiceClient,
    from: string,
    to: string,
    canOverwrite: boolean,
  ): Promise<string> {
    const poller = await this._blobOf(native, to).beginCopyFromURL(
      this._blobOf(native, from).url,
      canOverwrite ? {} : CREATE_ONLY,
    );
    const answer = await poller.pollUntilDone();
    if (answer.copyStatus !== undefined && answer.copyStatus !== 'success') {
      throw new AzureFailure(BucketStorageError);
    }
    return this._tagOf(answer.etag);
  }

  protected async deleteObjects(native: BlobServiceClient, keys: readonly string[]): Promise<void> {
    for (let index = 0; index < keys.length; index += DELETE_BATCH) {
      await Promise.all(
        keys
          .slice(index, index + DELETE_BATCH)
          .map((k) => this._blobOf(native, k).deleteIfExists()),
      );
    }
  }

  protected async signLink(
    native: BlobServiceClient,
    key: string,
    request: BucketLinkRequest,
  ): Promise<string> {
    const blob = this._blobOf(native, key);
    const expiresOn = new Date(Date.now() + request.expiresInSeconds * 1000);
    const sas: BlobGenerateSasUrlOptions = {
      permissions: BlobSASPermissions.parse(request.method === 'put' ? 'cw' : 'r'),
      expiresOn,
      ...(request.contentDisposition === undefined
        ? {}
        : { contentDisposition: request.contentDisposition }),
    };
    if (blob.credential instanceof StorageSharedKeyCredential) {
      return blob.generateSasUrl(sas);
    }
    const startsOn = new Date(Date.now() - CLOCK_SKEW_MS);
    const delegation = await native.getUserDelegationKey(startsOn, expiresOn);
    const query = generateBlobSASQueryParameters(
      { ...sas, startsOn, containerName: this.bucketName, blobName: key },
      delegation,
      native.accountName,
    );
    return `${blob.url}?${query.toString()}`;
  }

  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    if (e instanceof AzureFailure) {
      return e.kind;
    }
    const code = this._codeOf(e);
    const byName = NAMES[code ?? ''] ?? NAMES[this._nameOf(e) ?? ''];
    if (byName !== undefined) {
      return byName;
    }
    const status = this._statusOf(e);
    if (status !== undefined) {
      return STATUSES[status];
    }
    return code !== undefined && NETWORK_CODES.has(code) ? BucketUnavailableError : undefined;
  }

  /** The pipeline options: `.native(...)`, with `requestTimeoutMs` as the try timeout. */
  private _pipelineOf(): StoragePipelineOptions {
    const { requestTimeoutMs } = this.resolved();
    const own = this._library;
    if (requestTimeoutMs === undefined) {
      return own;
    }
    if (own.retryOptions?.tryTimeoutInMs !== undefined) {
      logger
        .named(this)
        .warn('The tryTimeoutInMs of .native(...) is replaced by requestTimeoutMs', {
          bucket: this.name,
        });
    }
    return {
      ...own,
      retryOptions: { ...own.retryOptions, tryTimeoutInMs: requestTimeoutMs },
    };
  }

  /**
   * The account of the options: a connection string, or a URL with its credential.
   * @throws {DeveloperError} `leyyo.bucket.azure.missing-account` without either.
   */
  private _account():
    | { connectionString: string; url?: undefined; credential?: undefined }
    | {
        connectionString?: undefined;
        url: string;
        credential: BucketAzureOptions['credential'];
      } {
    const { connectionString, url, credential } = this.resolved();
    if (connectionString !== undefined && connectionString !== '') {
      return { connectionString };
    }
    if (url === undefined || url === '') {
      throw new DeveloperError(
        'leyyo.bucket.azure.missing-account',
        'An Azure bucket needs a connection string or the URL of its account',
        {
          bucket: this.name,
          hint: 'The Blob client reaches the account either through a connection string or through its URL (with a SAS or a credential); the bucket has neither.',
          fix: `Give the "${this.name}" bucket one of them: BUCKET_AZURE_CONNECTION_STRING or BUCKET_AZURE_URL in the config (BUCKET_AZURE_<NAME>_* for a named bucket), or .configure({ name, url, credential: new DefaultAzureCredential() }) in code.`,
        },
      );
    }
    return { url, credential };
  }

  /** Whether a URL carries a SAS (its `sig` parameter). */
  private _hasSas(url: string): boolean {
    try {
      return new URL(url).searchParams.has('sig');
    } catch {
      return false;
    }
  }

  /** The blob of a full key. */
  private _blobOf(native: BlobServiceClient, key: string): BlobClient {
    return native.getContainerClient(this.bucketName).getBlobClient(key);
  }

  /** What the storage knows of a blob, from its properties or a download answer. */
  private _infoOf(
    key: string,
    answer: {
      contentLength?: number | undefined;
      etag?: string | undefined;
      lastModified?: Date | undefined;
      contentType?: string | undefined;
      contentDisposition?: string | undefined;
      cacheControl?: string | undefined;
      metadata?: Record<string, string> | undefined;
    },
  ): BucketObjectInfo {
    return {
      key,
      size: answer.contentLength ?? 0,
      etag: this._tagOf(answer.etag),
      lastModified: answer.lastModified ?? new Date(0),
      contentType: answer.contentType ?? 'application/octet-stream',
      ...(answer.contentDisposition === undefined
        ? {}
        : { contentDisposition: answer.contentDisposition }),
      ...(answer.cacheControl === undefined ? {} : { cacheControl: answer.cacheControl }),
      metadata: { ...answer.metadata },
    };
  }

  /** An entity tag without quotes. */
  private _tagOf(etag: string | undefined): string {
    return (etag ?? '').replaceAll('"', '');
  }

  /** The error code of a `RestError` (`BlobNotFound`) or of a socket (`ECONNREFUSED`). */
  private _codeOf(e: unknown): string | undefined {
    return typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string'
      ? e.code
      : undefined;
  }

  /** The name of an error. */
  private _nameOf(e: unknown): string | undefined {
    return typeof e === 'object' && e !== null && 'name' in e && typeof e.name === 'string'
      ? e.name
      : undefined;
  }

  /** The HTTP status of a `RestError`. */
  private _statusOf(e: unknown): number | undefined {
    return typeof e === 'object' &&
      e !== null &&
      'statusCode' in e &&
      typeof e.statusCode === 'number'
      ? e.statusCode
      : undefined;
  }
}
