import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type {
  BlobClient,
  BlobGenerateSasUrlOptions,
  BlobItem,
  BlobServiceClient,
  BlockBlobClient,
  BlockBlobUploadOptions,
  ListBlobsFlatSegmentResponse,
  ListBlobsHierarchySegmentResponse,
  RequestPolicy,
  RequestPolicyFactory,
  StoragePipelineOptions,
} from '@azure/storage-blob';
import { DeveloperError, logger, type HookSet } from '@leyyo/core';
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
import { azureCredentials } from '@leyyo/cloud-azure';
import {
  BucketAzureConfig,
  type BucketAzureConf,
  type BucketAzureOptions,
} from './config/azure.config.ts';
import { azureSdk } from './azure-sdk.ts';

const log = logger.named('leyyo.bucket.BucketAzure');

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

/** What `upload.json` of a multipart upload holds: the full key it writes and its headers. */
interface AzureUpload {
  readonly key: string;
  readonly start: BucketMultipartStart;
}

/** The poller of a copy, and what it gives once the copy is done. */
type CopyPoller = Awaited<ReturnType<BlobClient['beginCopyFromURL']>>;
type CopyResult = Awaited<ReturnType<CopyPoller['pollUntilDone']>>;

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
  ServerBusy: BucketQuotaError, // the throttling of the storage account: a 429 (2026-11-15)
  OperationTimedOut: BucketTimeoutError,
  // An abort of the time limit of a request; the caller's own signal never reaches this map (the
  // base rejects with its reason first).
  AbortError: BucketTimeoutError,
  InternalError: BucketStorageError,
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
  429: BucketQuotaError,
  // A server that answers is reached (dsr.10.1): its failures never take the connection down.
  500: BucketStorageError,
  502: BucketStorageError,
  503: BucketQuotaError,
  504: BucketTimeoutError,
};

/**
 * The metadata of a create-only put that tells the write from another one: a random text per call,
 * never given to callers, whose names start with a letter (Azure takes no `-` in a name).
 */
const WRITE_TOKEN = '_leyyo_write';

/** Only a blob that does not exist yet. */
const CREATE_ONLY = { conditions: { ifNoneMatch: '*' } } as const;
const DELETE_BATCH = 100;
const STREAM_BUFFER_BYTES = 8 * 1024 * 1024;
const STREAM_CONCURRENCY = 4;
/** The limits of the blocks of a block blob (service version 2019-12-12 and later). */
const PART_LIMITS: BucketPartLimits = Object.freeze({
  minPartBytes: 1,
  maxPartBytes: 4000 * 1024 * 1024,
  maxParts: 50_000,
});
/** The folder of the blobs of the multipart uploads, never listed. */
const PARTS = '.leyyo-parts';
/** The blob of an upload with its key and headers, and the one that takes its blocks. */
const UPLOAD_FILE = 'upload.json';
const DATA_FILE = 'data';
/** An upload id: a UUID. */
const UPLOAD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The entity tag of a part: its MD5 in hex. */
const MD5_HEX = /^[0-9a-f]{32}$/;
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
 * upload, and Azure does not hold it to the given media type nor to a size: a SAS signs no
 * request header, so `canBindSize` is `false` and `signUrl` refuses `contentLengthBytes`.
 *
 * Multipart uploads are blocks (`Put Block`, then `Put Block List`), 1 byte to 4000 MiB, at most
 * 50000. Azure has no upload of its own, and the blocks of a blob belong to every writer of it, so
 * an upload has two blobs under `.leyyo-parts/<id>/` (below the prefix of the connection, hidden
 * from `list`): `upload.json` with the key and the headers, and `data` that takes the blocks. The
 * completion commits `data`, copies it to the key on the storage and deletes both; `abortMultipart`
 * deletes them. An upload left open keeps its blobs: a lifecycle rule of the account removes them.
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
   * A SAS cannot bind the size of an upload: it signs the resource, the rights and the time, never
   * a header of the request, and has no length condition.
   */
  override get canBindSize(): boolean {
    return false;
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660); none
   * when the options give none (the provider's own `https` address).
   */
  protected override transportOf(options: BucketAzureOptions): readonly BucketTransport[] {
    const address =
      options.connectionString === undefined
        ? options.url
        : this._blobEndpointOf(options.connectionString);
    // The query of a URL is its SAS: never part of the report.
    return address === undefined ? [] : [{ address: address.replace(/[?#].*$/, '') }];
  }

  /**
   * Creates the service client: from the `credential` of the code with the URL, else the connection
   * string, else a URL with a SAS as it is, else the URL with the Entra ID credentials of
   * `@leyyo/cloud-azure` (`DefaultAzureCredential` without a source).
   * @throws {DeveloperError} `leyyo.bucket.azure.missing-account` without a connection string and a
   * URL; `leyyo.bucket.azure.repeated-credential` with more than one way to authenticate;
   * `leyyo.cloud.azure.*` when the Entra ID options don't fit together.
   */
  protected async open(): Promise<BlobServiceClient> {
    const pipeline = this._pipelineOf();
    const account = this._account();
    // Loaded on the first open: an application whose bucket never opens never loads it.
    const { AnonymousCredential, BlobServiceClient, newPipeline } = await azureSdk.blob();
    let client: BlobServiceClient;
    if (account.connectionString !== undefined) {
      client = BlobServiceClient.fromConnectionString(account.connectionString, pipeline);
    } else {
      const { url, credential } = account;
      client = new BlobServiceClient(
        url,
        credential ??
          (this._hasSas(url)
            ? new AnonymousCredential()
            : azureCredentials.credentialOf(this.resolved())),
        pipeline,
      );
    }
    const ms = this.requestTimeoutOf();
    if (ms === 0) {
      return client;
    }
    // The same account and credential, with a policy that gives every request a time limit.
    const limited = newPipeline(client.credential, pipeline);
    limited.factories.push(this._limitOf(ms));
    return new BlobServiceClient(client.url, limited);
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected async checkBucket(native: BlobServiceClient): Promise<void> {
    if (!(await native.getContainerClient(this.bucketName).exists())) {
      throw new BucketReportedError(BucketNotFoundError);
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
    const token = write.canOverwrite ? undefined : randomUUID();
    const options: BlockBlobUploadOptions = {
      blobHTTPHeaders: {
        blobContentType: write.contentType,
        ...(write.contentDisposition === undefined
          ? {}
          : { blobContentDisposition: write.contentDisposition }),
        ...(write.cacheControl === undefined ? {} : { blobCacheControl: write.cacheControl }),
      },
      metadata: { ...write.metadata, ...(token === undefined ? {} : { [WRITE_TOKEN]: token }) },
      ...(token === undefined ? {} : CREATE_ONLY),
      ...(write.signal === undefined ? {} : { abortSignal: write.signal }),
    };
    try {
      const answer =
        write.body instanceof Uint8Array
          ? await blob.upload(write.body, write.body.byteLength, options)
          : await blob.uploadStream(
              Readable.fromWeb(write.body),
              STREAM_BUFFER_BYTES,
              STREAM_CONCURRENCY,
              options,
            );
      return this.etagOf(answer.etag);
    } catch (e) {
      const etag = token === undefined ? undefined : await this._ownWriteOf(blob, token, e);
      if (etag === undefined) {
        throw e;
      }
      return etag;
    }
  }

  /**
   * The entity tag of the blob a create-only put wrote itself, when the put failed as a conflict:
   * the SDK sends a put again after a lost answer, and the second one meets the blob of the first.
   * `undefined` when the blob is another writer's or cannot be read.
   */
  private async _ownWriteOf(
    blob: BlockBlobClient,
    token: string,
    error: unknown,
  ): Promise<string | undefined> {
    const status = this.fieldOf(error, 'statusCode');
    if (status !== 409 && status !== 412) {
      return undefined;
    }
    const found = await blob.getProperties().catch(() => undefined);
    return found?.metadata?.[WRITE_TOKEN] === token ? this.etagOf(found.etag) : undefined;
  }

  protected async readObject(
    native: BlobServiceClient,
    key: string,
    range?: BucketRange,
  ): Promise<BucketRead> {
    const answer = await this._blobOf(native, key).download(
      range?.start ?? 0,
      range?.end === undefined ? undefined : range.end - range.start + 1,
    );
    const stream = answer.readableStreamBody;
    if (!(stream instanceof Readable)) {
      throw new BucketReportedError(BucketStorageError);
    }
    // The time limit of a request ends with the headers; the body is limited where it stalls.
    const body = this.idleRead(
      Readable.toWeb(stream) as ReadableStream<Uint8Array>,
      this.requestTimeoutOf(),
    );
    const total = /\/(\d+)$/.exec(answer.contentRange ?? '')?.[1];
    return {
      info: this._infoOf(key, {
        ...answer,
        contentLength: total === undefined ? answer.contentLength : Number(total),
      }),
      isDecoded: (answer.contentEncoding ?? '') !== '',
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
      if (this.fieldOf(e, 'statusCode') === 404) {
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
    const parts = `${this._partsRoot()}/`;
    return {
      // The blobs of multipart uploads are never listed.
      items: page.blobs
        .filter((i) => !i.name.startsWith(parts))
        .map((i) => ({
          key: i.name,
          size: i.properties.contentLength ?? 0,
          etag: this.etagOf(i.properties.etag),
          lastModified: i.properties.lastModified,
        })),
      prefixes: page.prefixes.filter((p) => p !== parts),
      ...(page.token === undefined || page.token === '' ? {} : { cursor: page.token }),
    };
  }

  protected async copyObject(
    native: BlobServiceClient,
    from: string,
    to: string,
    canOverwrite: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    const poller = await this._blobOf(native, to).beginCopyFromURL(this._blobOf(native, from).url, {
      ...(canOverwrite ? {} : CREATE_ONLY),
      ...(signal === undefined ? {} : { abortSignal: signal }),
    });
    const answer = await this._copied(poller);
    if (answer.copyStatus !== undefined && answer.copyStatus !== 'success') {
      throw new BucketReportedError(BucketStorageError);
    }
    return this.etagOf(answer.etag);
  }

  /**
   * The answer of a copy once it is done, within `requestTimeoutMs`: a copy the storage keeps
   * pending would be polled for ever. A copy that runs out of time is stopped on the storage too
   * (best effort), so it does not finish later behind the caller's back.
   */
  private async _copied(poller: CopyPoller): Promise<CopyResult> {
    const ms = this.requestTimeoutOf();
    if (ms === 0) {
      return poller.pollUntilDone();
    }
    const done = poller.pollUntilDone();
    // Its failure after the time ran out has nobody to go to.
    done.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        poller.stopPolling();
        poller.cancelOperation().catch((e: unknown) => {
          log.warn('a copy that ran out of time could not be stopped', e, {
            bucket: this.name,
          });
        });
        reject(
          new BucketReportedError(BucketTimeoutError, `The copy took more than ${String(ms)} ms`),
        );
      }, ms);
    });
    try {
      return await Promise.race([done, expired]);
    } finally {
      clearTimeout(timer);
    }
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
    const { BlobSASPermissions, generateBlobSASQueryParameters, StorageSharedKeyCredential } =
      await azureSdk.blob();
    const blob = this._blobOf(native, key);
    const expiresOn = new Date(Date.now() + request.expiresInSeconds * 1000);
    // A SAS cannot bind the media type of an upload (its contentType is a header of the answer to a
    // read), so a put link's type is not enforced here; the get link's disposition (attachment by
    // default) keeps an uploaded HTML or SVG file from being rendered.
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
    native: BlobServiceClient,
    key: string,
    start: BucketMultipartStart,
  ): Promise<string> {
    const uploadId = randomUUID();
    const upload: AzureUpload = { key, start };
    const text = JSON.stringify(upload);
    await this._partBlobOf(native, uploadId, UPLOAD_FILE).upload(text, Buffer.byteLength(text), {
      blobHTTPHeaders: { blobContentType: 'application/json' },
    });
    return uploadId;
  }

  protected override async writePart(
    native: BlobServiceClient,
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<string> {
    await this._uploadOf(native, key, uploadId);
    // Azure checks the block against its MD5 (`Content-MD5`), so the hash stays MD5: in slices,
    // with a turn of the event loop between them.
    const md5 = await bucketDigest.md5Of(bytes);
    const etag = md5.toString('hex');
    await this._partBlobOf(native, uploadId, DATA_FILE).stageBlock(
      this._blockIdOf(partNumber, etag),
      bytes,
      bytes.byteLength,
      {
        transactionalContentMD5: md5,
        ...(signal === undefined ? {} : { abortSignal: signal }),
      },
    );
    return etag;
  }

  protected override async completeParts(
    native: BlobServiceClient,
    key: string,
    uploadId: string,
    parts: readonly BucketPart[],
    signal?: AbortSignal,
  ): Promise<string> {
    const { start } = await this._uploadOf(native, key, uploadId);
    if (parts.some((p) => !MD5_HEX.test(p.etag))) {
      throw this.partFailure(key);
    }
    const data = this._partBlobOf(native, uploadId, DATA_FILE);
    try {
      await data.commitBlockList(
        parts.map((p) => this._blockIdOf(p.partNumber, p.etag)),
        {
          blobHTTPHeaders: {
            blobContentType: start.contentType,
            ...(start.contentDisposition === undefined
              ? {}
              : { blobContentDisposition: start.contentDisposition }),
            ...(start.cacheControl === undefined ? {} : { blobCacheControl: start.cacheControl }),
          },
          metadata: { ...start.metadata },
          ...(signal === undefined ? {} : { abortSignal: signal }),
        },
      );
    } catch (e) {
      // A block id that was never staged: a part not written, or an entity tag of another write.
      throw this.fieldOf(e, 'code') === 'InvalidBlockList' ? this.partFailure(key) : e;
    }
    // The headers and the metadata go with the copy. The upload stays until it is done, so a
    // completion that failed here can be called again.
    const etag = await this.copyObject(native, data.name, key, true, signal);
    try {
      await this._dropParts(native, uploadId);
    } catch (e) {
      // The object is written; the blobs left behind go with the lifecycle rule of the account.
      log.warn('The parts of a completed upload were not deleted', {
        bucket: this.name,
        uploadId,
        error: e,
      });
    }
    return etag;
  }

  protected override async abortParts(
    native: BlobServiceClient,
    key: string,
    uploadId: string,
  ): Promise<void> {
    if (!UPLOAD_ID.test(uploadId)) {
      return;
    }
    const upload = await this._findUploadOf(native, uploadId);
    // Blobs left by a completion whose clean-up failed have no upload blob; they go too.
    if (upload === undefined || upload.key === key) {
      await this._dropParts(native, uploadId);
    }
  }

  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    const code = this.fieldOf(e, 'code');
    const name = this.fieldOf(e, 'name');
    const byName =
      (typeof code === 'string' ? NAMES[code] : undefined) ??
      (typeof name === 'string' ? NAMES[name] : undefined);
    if (byName !== undefined) {
      return byName;
    }
    const status = this.fieldOf(e, 'statusCode');
    if (typeof status === 'number') {
      return STATUSES[status];
    }
    return this.isNetworkCode(code) ? BucketUnavailableError : undefined;
  }

  /**
   * A policy that gives a request without a time limit `ms`: the HTTP client aborts it when its
   * answer has not begun by then (the body of a download is not limited by it).
   */
  private _limitOf(ms: number): RequestPolicyFactory {
    return {
      create: (next: RequestPolicy): RequestPolicy => ({
        sendRequest: (request) => {
          if (!(request.timeout > 0)) {
            request.timeout = ms;
          }
          return next.sendRequest(request);
        },
      }),
    };
  }

  /** The pipeline options: `.native(...)`, with `requestTimeoutMs` as the try timeout. */
  private _pipelineOf(): StoragePipelineOptions {
    const { requestTimeoutMs } = this.resolved();
    const own = this._library;
    if (requestTimeoutMs === undefined) {
      return own;
    }
    if (own.retryOptions?.tryTimeoutInMs !== undefined) {
      log.warn('The tryTimeoutInMs of .native(...) is replaced by requestTimeoutMs', {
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
   * @throws {DeveloperError} `leyyo.bucket.azure.missing-account` without either;
   * `leyyo.bucket.azure.repeated-credential` with more than one of a code credential, a connection
   * string, a SAS in the URL and an Entra ID source.
   */
  private _account():
    | { connectionString: string; url?: undefined; credential?: undefined }
    | {
        connectionString?: undefined;
        url: string;
        credential: BucketAzureOptions['credential'];
      } {
    const options = this.resolved();
    const { connectionString, url, credential } = options;
    const hasConnection = connectionString !== undefined && connectionString !== '';
    const given = [
      credential === undefined ? undefined : 'credential',
      hasConnection ? 'connectionString' : undefined,
      !hasConnection && url !== undefined && this._hasSas(url) ? 'sas' : undefined,
      azureCredentials.hasSource(options) ? 'entra-id' : undefined,
    ].filter((i) => i !== undefined);
    if (given.length > 1) {
      throw new DeveloperError(
        'leyyo.bucket.azure.repeated-credential',
        'An Azure bucket takes one way to authenticate',
        {
          connection: this.name,
          driver: this.tech,
          given,
          hint: 'The Blob client authenticates one way: a credential of the code, a connection string, a SAS in the URL or the Entra ID options; with more it would be unclear which one the calls use.',
          fix: `Keep one on the "${this.name}" bucket: credential in .configure(...), BUCKET_AZURE_CONNECTION_STRING, a BUCKET_AZURE_URL with a SAS, or the Entra ID options (BUCKET_AZURE_CLIENT_SECRET, _CLIENT_CERTIFICATE_PATH, _FEDERATED_TOKEN_FILE, _MANAGED_IDENTITY_CLIENT_ID).`,
        },
      );
    }
    if (hasConnection) {
      return { connectionString };
    }
    if (url === undefined || url === '') {
      throw new DeveloperError(
        'leyyo.bucket.azure.missing-account',
        'An Azure bucket needs a connection string or the URL of its account',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The Blob client reaches the account either through a connection string or through its URL (with a SAS or a credential); the bucket has neither.',
          fix: `Give the "${this.name}" bucket one of them: BUCKET_AZURE_CONNECTION_STRING or BUCKET_AZURE_URL in the config (BUCKET_AZURE_<NAME>_* for a named bucket), or .configure({ name, url }) in code with the Entra ID options or DefaultAzureCredential.`,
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

  /**
   * The upload of an id, for the full key it writes.
   * @throws {BucketReportedError} of `BucketInputError` for an id of something else, of
   * `BucketObjectNotFoundError` when the upload is gone (completed or aborted) or writes another key.
   */
  private async _uploadOf(
    native: BlobServiceClient,
    key: string,
    uploadId: string,
  ): Promise<AzureUpload> {
    if (!UPLOAD_ID.test(uploadId)) {
      throw new BucketReportedError(BucketInputError, 'The upload id is not one of this driver');
    }
    const upload = await this._findUploadOf(native, uploadId);
    if (upload?.key !== key) {
      throw new BucketReportedError(BucketObjectNotFoundError, 'The upload is gone');
    }
    return upload;
  }

  /** The upload of an id; `undefined` when its blob is gone. */
  private async _findUploadOf(
    native: BlobServiceClient,
    uploadId: string,
  ): Promise<AzureUpload | undefined> {
    try {
      const raw = await this._partBlobOf(native, uploadId, UPLOAD_FILE).downloadToBuffer();
      return JSON.parse(raw.toString('utf8')) as AzureUpload;
    } catch (e) {
      if (this.fieldOf(e, 'statusCode') === 404) {
        return undefined;
      }
      throw e;
    }
  }

  /** Deletes the blobs of an upload, the upload blob first: a part written meanwhile finds it gone. */
  private async _dropParts(native: BlobServiceClient, uploadId: string): Promise<void> {
    await this._partBlobOf(native, uploadId, UPLOAD_FILE).deleteIfExists();
    const data = this._partBlobOf(native, uploadId, DATA_FILE);
    // Blocks that were never committed are no blob yet and cannot be deleted; an empty blob
    // written over them drops them.
    await data.upload('', 0);
    await data.deleteIfExists();
  }

  /** The folder of the blobs of every upload: under the prefix of the connection. */
  private _partsRoot(): string {
    return this.prefix === undefined ? PARTS : `${this.prefix}/${PARTS}`;
  }

  /** A blob of an upload. */
  private _partBlobOf(native: BlobServiceClient, uploadId: string, name: string): BlockBlobClient {
    return this._blobOf(native, `${this._partsRoot()}/${uploadId}/${name}`).getBlockBlobClient();
  }

  /**
   * The block id of a part: the part number and its MD5, all of one length (a blob takes block
   * ids of one length only), base64 as Azure wants it.
   */
  private _blockIdOf(partNumber: number, etag: string): string {
    return Buffer.from(`${String(partNumber).padStart(5, '0')}-${etag}`).toString('base64');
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
      etag: this.etagOf(answer.etag),
      lastModified: answer.lastModified ?? new Date(0),
      contentType: answer.contentType ?? 'application/octet-stream',
      ...(answer.contentDisposition === undefined
        ? {}
        : { contentDisposition: answer.contentDisposition }),
      ...(answer.cacheControl === undefined ? {} : { cacheControl: answer.cacheControl }),
      metadata: Object.fromEntries(
        Object.entries(answer.metadata ?? {}).filter(([k]) => k !== WRITE_TOKEN),
      ),
    };
  }

  /**
   * The blob endpoint of a connection string: its `BlobEndpoint`, Azurite's for
   * `UseDevelopmentStorage=true`, else the account's address under `DefaultEndpointsProtocol`;
   * `undefined` when it names no account.
   */
  private _blobEndpointOf(connectionString: string): string | undefined {
    const parts = new Map<string, string>();
    for (const pair of connectionString.split(';')) {
      const at = pair.indexOf('=');
      if (at > 0) {
        parts.set(pair.slice(0, at).trim().toLowerCase(), pair.slice(at + 1).trim());
      }
    }
    const given = parts.get('blobendpoint');
    if (given !== undefined) {
      return given;
    }
    if (parts.get('usedevelopmentstorage')?.toLowerCase() === 'true') {
      return 'http://127.0.0.1:10000';
    }
    const account = parts.get('accountname');
    if (account === undefined) {
      return undefined;
    }
    const protocol = parts.get('defaultendpointsprotocol') ?? 'https';
    const suffix = parts.get('endpointsuffix') ?? 'core.windows.net';
    return `${protocol}://${account}.blob.${suffix}`;
  }
}
