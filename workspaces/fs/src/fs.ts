import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DeveloperError, logger, type HookSet } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketBase,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  bucketPager,
  BucketRangeError,
  BucketReportedError,
  BucketSetup,
  BucketTimeoutError,
  BucketUnavailableError,
  type BucketErrorClass,
  type BucketLinkMethod,
  type BucketLinkRequest,
  type BucketListItem,
  type BucketListRequest,
  type BucketListResult,
  type BucketMetadata,
  type BucketObject,
  type BucketObjectInfo,
  type BucketRange,
  type BucketSettings,
  type BucketWrite,
  type BucketHook,
} from '@leyyo/bucket';
import { BucketFsConfig, type BucketFsOptions } from './config/fs.config.ts';
import type { BucketFsFiles } from './files.ts';
import { bucketFsLocalFiles } from './local-files.ts';

/** The setup of `BucketFs`: `.configure(...)`, `.attach()`; it takes no `.native(...)`. */
export class BucketFsSetup extends BucketSetup<BucketFs, BucketFsOptions> {}

/** What a file system bucket works with: the `native` of `BucketFs`. */
export interface BucketFsNative {
  /** The file operations. */
  readonly files: BucketFsFiles;
  /** The root that holds the buckets. */
  readonly root: string;
  /** The objects, each at the hash path of its key. */
  readonly objects: string;
  /** The metadata, a `<key>.json` file under it per object. */
  readonly metadata: string;
  /** The files being written, renamed into place when complete. */
  readonly temporary: string;
  /**
   * The intents of the bucket: a file per write or delete under way that names the data files
   * it may leave behind; settled when the operation ends, else by the sweep.
   */
  readonly intents: string;
}

/** What one sweep removed. */
export interface BucketFsSweepResult {
  /** Files in `<root>/.leyyo-tmp` older than `maxAgeMs` that were deleted. */
  readonly temporaryFiles: number;
  /** Intents older than `maxAgeMs` that were settled. */
  readonly intents: number;
  /** Data files no metadata points to that were deleted. */
  readonly dataFiles: number;
  /** Whether the sweep stopped at `limit` with more left for the next one. */
  readonly hasMore: boolean;
}

/** A signed link that `checkLink` accepted. */
export interface BucketFsCheckedLink {
  /** The key, without the prefix of the connection: give it to `get` or `put`. */
  readonly key: string;
  /** What the link allows. */
  readonly method: BucketLinkMethod;
  /** For `put`: the media type the upload must have. */
  readonly contentType?: string;
  /** For `get`: the `Content-Disposition` of the answer, `attachment` unless the link says else. */
  readonly contentDisposition?: string;
  /**
   * The headers the route answers a `get` with, besides the media type and the size:
   * `Content-Disposition` and `X-Content-Type-Options: nosniff`; empty for `put`.
   */
  readonly headers: Readonly<Record<string, string>>;
}

/** What the metadata file of an object holds. */
interface FsMeta {
  readonly key: string;
  readonly hash: string;
  readonly size: number;
  readonly lastModified: string;
  readonly etag: string;
  readonly contentType: string;
  readonly contentDisposition?: string;
  readonly cacheControl?: string;
  readonly metadata: BucketMetadata;
  /** The data file, `<hash>-<uuid>`; written before 2026-11-15 the data file was `<hash>`. */
  readonly file?: string;
}

/** A write or a delete under way: the data files it may leave behind. */
interface FsIntent {
  readonly path: string;
  readonly key: string;
  readonly files: readonly string[];
}

/** The link settings of a bucket that has links. */
interface FsLink {
  readonly baseUrl: string;
  readonly secret: string;
}

const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const META = '.leyyo-meta';
const TMP = '.leyyo-tmp';
const INTENTS = '.leyyo-intents';
const META_SUFFIX = '.json';
// A folder of the metadata tree never ends with `.json`, so it never meets the metadata file of a
// key (`a.json/b` and `a`): a key segment ending with `.json` and `~`s gets one `~` more.
const FOLDER_TO_ESCAPE = /\.json~*$/;
const ESCAPED_FOLDER = /\.json~+$/;
const DEFAULT_REQUEST_MS = 5000;
const DEFAULT_DISPOSITION = 'attachment';
const DEFAULT_SWEEP_AGE_MS = 86_400_000;
const DEFAULT_SWEEP_INTERVAL_MS = 3_600_000;
const DEFAULT_SWEEP_LIMIT = 1000;
// A data file: the SHA-1 hex of its key, then a UUID per write (only the hash before 2026-11-15).
const DATA_FILE = /^[0-9a-f]{40}(-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/;
const log = logger.named('leyyo.bucket.fs');

/**
 * A folder of a disk or of a network file system (NFS, SMB, a Kubernetes volume) as a bucket:
 * `BucketFs.create().configure(BUCKET_FS_CONFIG).attach()` reads `BUCKET_FS_*`,
 * `BucketFs.create('files').configure({ name: 'uploads', root: '/var/data' }).attach()` takes the
 * options. The root is mounted by the platform and never created by the driver; the start fails
 * when it is missing, not a directory or not writable, and with `requireMount` when it is not a
 * mount point.
 *
 * An object lives at `<root>/<bucket>/<h[0..3]>/<h[3..6]>/<h>-<uuid>`, `h` the SHA-1 hex of its
 * full key and a new UUID per write, written into `<root>/.leyyo-tmp` and renamed into place, so a
 * reader never sees half a file. Its key, size, media type, headers, metadata and data file are
 * `<root>/.leyyo-meta/<bucket>/<key>.json`, renamed into place after the data: the metadata file
 * makes the object, so a write that fails before it leaves the old object as it was, `list` walks
 * that tree and a file put into the bucket folder by other means is not an object. A write or a
 * delete first records an intent (`<root>/.leyyo-intents/<bucket>/<uuid>.json`) naming the data
 * files it may leave behind (the new one, the one it replaces) and settles it at the end; the sweep
 * (at connect, then hourly) settles the intents and deletes the files of `.leyyo-tmp` that are
 * older than `sweep.maxAgeMs` (24 hours). Links need `link` in the options and a route of the
 * application that checks them with `checkLink`.
 */
export class BucketFs<O extends BucketFsOptions = BucketFsOptions> extends BucketBase<
  BucketFsNative,
  O
> {
  private _files: BucketFsFiles | undefined;
  private _hasIntentFolder = false;
  private _sweepTimer: NodeJS.Timeout | undefined;
  private _sweeping: Promise<unknown> | undefined;
  private _isClosing = false;

  /** The setup of a file system bucket. */
  static create(name?: string): BucketFsSetup {
    return new BucketFsSetup(
      name,
      (settings, n, _library, hooks) =>
        new BucketFs<BucketFsOptions>('fs', n, settings, undefined, hooks),
      BucketFsConfig,
    );
  }

  /** Takes the driver, the name, the settings, what `.native(...)` gave and the own hooks. */
  protected constructor(
    tech: string,
    name: string,
    settings: BucketSettings<O, O>,
    library?: unknown,
    hooks?: HookSet<BucketHook>,
  ) {
    super(tech, name, settings, library, hooks);
  }

  /**
   * Opens the bucket, then sweeps the leftovers in the background (the start never waits for it)
   * and every `sweep.intervalMs` after.
   */
  override async connect(): Promise<void> {
    const wasConnected = this.isConnected;
    await super.connect();
    if (wasConnected) {
      return;
    }
    this._isClosing = false;
    this._sweepInBackground();
    const intervalMs = this._sweepOf().intervalMs;
    if (intervalMs > 0) {
      this._sweepTimer = setInterval(() => {
        this._sweepInBackground();
      }, intervalMs);
      this._sweepTimer.unref();
    }
  }

  /** Stops the sweep, waits for a running one, then closes the bucket. */
  override async close(): Promise<void> {
    clearInterval(this._sweepTimer);
    this._sweepTimer = undefined;
    this._isClosing = true;
    await this._sweeping;
    await super.close();
  }

  /**
   * Removes what failed writes and deletes left behind, at most `sweep.limit` entries: the files of
   * `<root>/.leyyo-tmp` older than `sweep.maxAgeMs` (shared by the buckets of the root), and the
   * data files the intents of this bucket name that no metadata points to, once the intent is
   * older than `sweep.maxAgeMs`. A file being written is newer, so it is never removed. The bucket
   * runs it at connect and every `sweep.intervalMs`; call it for a sweep now.
   * @throws {DeveloperError} `leyyo.bucket.not-open` before `connect`, and the error classes of the
   * package when the file system fails.
   */
  async sweep(): Promise<BucketFsSweepResult> {
    const native = this.native;
    try {
      return await this._sweep(native);
    } catch (e) {
      throw this.mapError(e, 'sweep');
    }
  }

  /** Whether the options have `link.baseUrl`. */
  override get hasLinks(): boolean {
    return this._linkOf() !== undefined;
  }

  /**
   * Checks a signed link for the route that serves the bucket: its path is under `baseUrl`, its
   * method is the request's, its signature (over the full key, the prefix of the connection
   * included, and the base path) is right and it has not expired. Gives the key, what the link
   * allows and the headers of the answer, or `undefined` (also for a URL that does not parse);
   * then answer 403. A `put` link without a media type is refused.
   */
  checkLink(url: string | URL, method: BucketLinkMethod): BucketFsCheckedLink | undefined {
    const linkOptions = this._linkOf();
    if (linkOptions === undefined) {
      return undefined;
    }
    let parsed: URL;
    let basePath: string;
    try {
      parsed = new URL(url, linkOptions.baseUrl);
      basePath = this._basePathOf(linkOptions.baseUrl);
    } catch {
      return undefined;
    }
    if (!parsed.pathname.startsWith(basePath)) {
      return undefined;
    }
    let key: string;
    try {
      key = parsed.pathname.slice(basePath.length).split('/').map(decodeURIComponent).join('/');
    } catch {
      return undefined;
    }
    const query = parsed.searchParams;
    const expires = Number(query.get('expires'));
    const signature = query.get('signature') ?? '';
    const contentType = query.get('type') ?? undefined;
    const contentDisposition = query.get('disposition') ?? undefined;
    if (query.get('method') !== method || !(expires * 1000 > Date.now())) {
      return undefined;
    }
    if (method === 'put' && contentType === undefined) {
      return undefined;
    }
    const full = this.prefix === undefined ? key : `${this.prefix}/${key}`;
    const expected = this._signatureOf(method, full, expires, contentType, contentDisposition);
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return undefined;
    }
    if (method === 'put') {
      return { key, method, ...(contentType === undefined ? {} : { contentType }), headers: {} };
    }
    const disposition = contentDisposition ?? DEFAULT_DISPOSITION;
    return {
      key,
      method,
      contentDisposition: disposition,
      headers: { 'Content-Disposition': disposition, 'X-Content-Type-Options': 'nosniff' },
    };
  }

  /**
   * The file operations of the bucket: the local file system. A driver over another file system
   * gives its own, connected.
   */
  protected openFiles(): Promise<BucketFsFiles> {
    return Promise.resolve(bucketFsLocalFiles);
  }

  /**
   * Checks the mount of the root with `requireMount`: its device differs from its parent's.
   * A mount can be lost while the application runs, so it is a runtime failure, not a developer
   * error.
   * @throws {BucketUnavailableError} when the root is not a mount point.
   */
  protected async checkMount(native: BucketFsNative): Promise<void> {
    if (this.options.requireMount !== true) {
      return;
    }
    const { files, root } = native;
    const own = await files.stat(root);
    const parent = await files.stat(files.dirname(root));
    if (own?.device === undefined || own.device === parent?.device) {
      throw new BucketReportedError(
        BucketUnavailableError,
        `The root is not a mount point; mount the volume first: ${root}`,
      );
    }
  }

  /**
   * Checks the options and builds the paths; touches nothing on the disk.
   * @throws {DeveloperError} `leyyo.bucket.invalid-options`.
   */
  protected async open(): Promise<BucketFsNative> {
    const { root } = this.options;
    const hasRoot = typeof root === 'string' && root !== '';
    if (!hasRoot || !BUCKET_NAME.test(this.bucketName)) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-options',
        'A file system bucket needs a root and a bucket name of a-z, 0-9, ".", "_" and "-"',
        {
          bucket: this.name,
          option: hasRoot ? 'name' : 'root',
          hint: 'The bucket is a folder under the root; the root must be given and the folder name must be safe on every file system.',
          fix: "Set BUCKET_FS_ROOT to the mounted folder and BUCKET_FS_NAME to a name of a-z, 0-9, ., _ and - (BUCKET_FS_<NAME>_* for a named bucket), or .configure({ root, name: 'uploads' }).",
        },
      );
    }
    const link = this.options.link;
    if (link?.baseUrl !== undefined && link.baseUrl !== '' && !URL.canParse(link.baseUrl)) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-options',
        'The link base URL of a file system bucket is an absolute URL',
        {
          bucket: this.name,
          option: 'link.baseUrl',
          hint: 'Links are built on this URL and checked against its path; a relative or broken one gives links nobody can open.',
          fix: 'Set BUCKET_FS_LINK_BASE_URL to the absolute URL of the route that serves the bucket, e.g. https://files.example.com/files, or leave it unset for no links.',
        },
      );
    }
    if (link?.baseUrl !== undefined && link.baseUrl !== '' && (link.secret ?? '').length < 32) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-options',
        'The link secret of a file system bucket has at least 32 characters',
        {
          bucket: this.name,
          option: 'link.secret',
          hint: 'Links are signed with an HMAC of this secret; a short one could be guessed, and anyone with it can sign links.',
          fix: 'Set BUCKET_FS_LINK_SECRET to a random secret of at least 32 characters (e.g. openssl rand -hex 32), or leave BUCKET_FS_LINK_BASE_URL unset for no links.',
        },
      );
    }
    const sweep = this.options.sweep;
    const wrongSweep =
      sweep?.maxAgeMs !== undefined && !(Number.isSafeInteger(sweep.maxAgeMs) && sweep.maxAgeMs > 0)
        ? 'sweep.maxAgeMs'
        : sweep?.intervalMs !== undefined &&
            !(Number.isSafeInteger(sweep.intervalMs) && sweep.intervalMs >= 0)
          ? 'sweep.intervalMs'
          : sweep?.limit !== undefined && !(Number.isSafeInteger(sweep.limit) && sweep.limit > 0)
            ? 'sweep.limit'
            : undefined;
    if (wrongSweep !== undefined) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-options',
        'A sweep option of a file system bucket is wrong',
        {
          bucket: this.name,
          option: wrongSweep,
          hint: 'The sweep removes what failed writes leave behind; its age and its limit must be above 0, its interval 0 (no repeat) or above.',
          fix: 'Set BUCKET_FS_SWEEP_MAX_AGE_MS (86400000 by default), BUCKET_FS_SWEEP_INTERVAL_MS (3600000, 0 for none) and BUCKET_FS_SWEEP_LIMIT (1000) to whole numbers, or leave them unset.',
        },
      );
    }
    const files = this._timedFiles(await this.openFiles());
    this._files = files;
    this._hasIntentFolder = false;
    return {
      files,
      root,
      objects: files.join(root, this.bucketName),
      metadata: files.join(root, META, this.bucketName),
      temporary: files.join(root, TMP),
      intents: files.join(root, INTENTS, this.bucketName),
    };
  }

  protected async shut(native: BucketFsNative): Promise<void> {
    await native.files.close();
  }

  /** Checks the root and that the bucket folder exists, within the time of a check. */
  protected checkBucket(native: BucketFsNative): Promise<void> {
    return this._timed(async () => {
      await this._checkRoot(native);
      const found = await native.files.stat(native.objects);
      if (found?.isDirectory !== true) {
        throw new BucketReportedError(
          BucketNotFoundError,
          `The bucket folder is missing: ${native.objects}`,
        );
      }
    });
  }

  /** Checks the root and creates the bucket folder and its metadata folder inside it. */
  protected createBucket(native: BucketFsNative): Promise<void> {
    return this._timed(async () => {
      await this._checkRoot(native);
      await native.files.mkdir(native.objects, true);
      await native.files.mkdir(native.metadata, true);
    });
  }

  protected async writeObject(
    native: BucketFsNative,
    key: string,
    write: BucketWrite,
  ): Promise<string> {
    const { files } = native;
    const hash = this._hashOf(key);
    const file = `${hash}-${randomUUID()}`;
    const target = this._objectPathOf(native, file);
    const temporary = files.join(native.temporary, randomUUID());
    const md5 = createHash('md5');
    let size = 0;
    const source = write.body instanceof Readable ? write.body : Readable.from([write.body]);
    let intent: FsIntent;
    let output: Writable;
    try {
      intent = await this._intentOf(native, key, file);
      output = await this._ready(files.createWriteStream(temporary));
    } catch (e) {
      source.destroy();
      throw e;
    }
    let etag: string;
    try {
      try {
        const counting = new Transform({
          transform(chunk: Buffer, _encoding, done): void {
            md5.update(chunk);
            size += chunk.length;
            done(null, chunk);
          },
        });
        await pipeline(source, counting, output);
        await files.mkdir(files.dirname(target), true);
        await files.rename(temporary, target, false);
      } finally {
        await files.unlink(temporary).catch(() => undefined);
      }
      etag = md5.digest('hex');
      // The metadata is the commit: until it is in place the old object stays as it was.
      await this._writeMeta(
        native,
        {
          key,
          hash,
          file,
          size,
          lastModified: new Date().toISOString(),
          etag,
          contentType: write.contentType,
          ...(write.contentDisposition === undefined
            ? {}
            : { contentDisposition: write.contentDisposition }),
          ...(write.cacheControl === undefined ? {} : { cacheControl: write.cacheControl }),
          metadata: write.metadata,
        },
        write.canOverwrite,
      );
    } catch (e) {
      await this._settleAfter(native, intent, e);
      throw e;
    }
    await this._settle(native, intent);
    return etag;
  }

  protected async readObject(
    native: BucketFsNative,
    key: string,
    range?: BucketRange,
  ): Promise<BucketObject> {
    const meta = await this._readMeta(native, key);
    if (meta === undefined) {
      throw new BucketReportedError(BucketObjectNotFoundError, 'No metadata of the key');
    }
    if (range !== undefined && range.start >= meta.size) {
      throw new BucketReportedError(BucketRangeError, 'The range starts after the end');
    }
    const body = await this._ready(
      native.files.createReadStream(
        this._objectPathOf(native, this._fileOf(meta)),
        range === undefined
          ? undefined
          : { start: range.start, ...(range.end === undefined ? {} : { end: range.end }) },
      ),
    );
    return { info: this._infoOf(meta), body };
  }

  protected async statObject(
    native: BucketFsNative,
    key: string,
  ): Promise<BucketObjectInfo | undefined> {
    const meta = await this._readMeta(native, key);
    return meta === undefined ? undefined : this._infoOf(meta);
  }

  protected async listObjects(
    native: BucketFsNative,
    request: BucketListRequest,
  ): Promise<BucketListResult> {
    // Only the folder of the prefix is walked: `a/b/c` starts at `a/b`.
    const slash = request.prefix.lastIndexOf('/');
    const start = slash < 0 ? [] : request.prefix.slice(0, slash).split('/');
    const items: BucketListItem[] = [];
    await this._walk(native, start, items);
    return bucketPager.page(items, request);
  }

  protected async copyObject(
    native: BucketFsNative,
    from: string,
    to: string,
    canOverwrite: boolean,
  ): Promise<string> {
    const { files } = native;
    const meta = await this._readMeta(native, from);
    if (meta === undefined) {
      throw new BucketReportedError(BucketObjectNotFoundError, 'No metadata of the key');
    }
    const hash = this._hashOf(to);
    const file = `${hash}-${randomUUID()}`;
    const target = this._objectPathOf(native, file);
    const temporary = files.join(native.temporary, randomUUID());
    const intent = await this._intentOf(native, to, file);
    try {
      try {
        await files.copyFile(this._objectPathOf(native, this._fileOf(meta)), temporary);
        await files.mkdir(files.dirname(target), true);
        await files.rename(temporary, target, false);
      } finally {
        await files.unlink(temporary).catch(() => undefined);
      }
      await this._writeMeta(
        native,
        { ...meta, key: to, hash, file, lastModified: new Date().toISOString() },
        canOverwrite,
      );
    } catch (e) {
      await this._settleAfter(native, intent, e);
      throw e;
    }
    await this._settle(native, intent);
    return meta.etag;
  }

  protected async deleteObjects(native: BucketFsNative, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const meta = await this._readMeta(native, key);
      if (meta === undefined) {
        // No object; a data file of the old layout (`<hash>`) without metadata goes too.
        await native.files.unlink(this._objectPathOf(native, this._hashOf(key)));
        continue;
      }
      // The intent first, then the metadata: an object without it is no longer an object, and a
      // data file that fails to go is settled later instead of staying on the disk for good.
      const intent = await this._intentOf(native, key);
      const metaPath = this._metaPathOf(native, key);
      try {
        if (await native.files.unlink(metaPath)) {
          await this._prune(native, metaPath);
        }
      } catch (e) {
        await this._settleAfter(native, intent, e);
        throw e;
      }
      await this._settle(native, intent);
    }
  }

  protected signLink(
    _native: BucketFsNative,
    key: string,
    request: BucketLinkRequest,
  ): Promise<string> {
    // hasLinks is checked before, so the link options exist.
    const linkOptions = this._linkOf() ?? { baseUrl: '', secret: '' };
    const short = this.prefix === undefined ? key : key.slice(this.prefix.length + 1);
    const expires = Math.floor(Date.now() / 1000) + request.expiresInSeconds;
    // The full key and the base path are signed, so a link of one connection (prefix) or route
    // never opens another that shares the secret.
    const signature = this._signatureOf(
      request.method,
      key,
      expires,
      request.contentType,
      request.contentDisposition,
    );
    const base = linkOptions.baseUrl.endsWith('/')
      ? linkOptions.baseUrl
      : `${linkOptions.baseUrl}/`;
    const url = new URL(short.split('/').map(encodeURIComponent).join('/'), base);
    url.searchParams.set('method', request.method);
    url.searchParams.set('expires', String(expires));
    if (request.contentType !== undefined) {
      url.searchParams.set('type', request.contentType);
    }
    if (request.contentDisposition !== undefined) {
      url.searchParams.set('disposition', request.contentDisposition);
    }
    url.searchParams.set('signature', signature.toString());
    return Promise.resolve(url.toString());
  }

  protected errorClassOf(e: unknown): BucketErrorClass | undefined {
    return (this._files ?? bucketFsLocalFiles).errorClassOf(e);
  }

  /**
   * Checks the root: it exists, is a directory, is a mount point with `requireMount`, and takes a
   * file (a probe written and deleted under `.leyyo-tmp`, the only folder created in it).
   */
  private async _checkRoot(native: BucketFsNative): Promise<void> {
    const { files, root } = native;
    const found = await files.stat(root);
    if (found === undefined) {
      throw new BucketReportedError(BucketNotFoundError, `The root is missing: ${root}`);
    }
    if (!found.isDirectory) {
      throw new BucketReportedError(BucketNotFoundError, `The root is not a directory: ${root}`);
    }
    await this.checkMount(native);
    const probe = files.join(native.temporary, `probe-${randomUUID()}`);
    try {
      await files.mkdir(native.temporary, false);
      await files.writeFile(probe, '');
      await files.unlink(probe);
    } catch (e) {
      if (files.errorClassOf(e) === BucketAuthenticationError) {
        throw new BucketReportedError(
          BucketAuthenticationError,
          `The root is not writable: ${root}`,
        );
      }
      throw e;
    }
  }

  /** Runs a check within `requestTimeoutMs` (5 seconds by default), so a hung mount fails it. */
  private _timed(check: () => Promise<void>): Promise<void> {
    return this._within(check(), 'check');
  }

  /** The time one request may take: `requestTimeoutMs`, 5 seconds by default; `0` is none. */
  private _requestMs(): number {
    return this.requestTimeoutOf(DEFAULT_REQUEST_MS);
  }

  /** A request within `requestTimeoutMs`, else `BucketTimeoutError`. */
  private async _within<T>(work: Promise<T>, what: string): Promise<T> {
    const ms = this._requestMs();
    if (ms === 0) {
      return work;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new BucketReportedError(
            BucketTimeoutError,
            `The ${what} took more than ${String(ms)} ms`,
          ),
        );
      }, ms);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A stream once its file is open (it emits `ready`), within `requestTimeoutMs`, else
   * `BucketUnavailableError` and the stream is destroyed. The transfer after the open is not
   * limited, so a large object is never cut.
   */
  private async _ready<S extends Readable | Writable>(stream: S): Promise<S> {
    const opened = new Promise<S>((resolve, reject) => {
      const onError = (e: Error): void => {
        reject(e);
      };
      stream.once('error', onError);
      stream.once('ready', () => {
        stream.off('error', onError);
        resolve(stream);
      });
    });
    try {
      return await this._within(opened, 'open of a file');
    } catch (e) {
      stream.destroy();
      throw e;
    }
  }

  /**
   * The file operations with every request within `requestTimeoutMs`, so a hung mount or server
   * fails the call instead of blocking it. Streams are given as they are (`readObject` and
   * `writeObject` wait for their open with `_ready`); `copyFile` is one call that moves the whole
   * file, so it is not limited, but the metadata read before it is.
   */
  private _timedFiles(files: BucketFsFiles): BucketFsFiles {
    return {
      join: (...parts) => files.join(...parts),
      dirname: (path) => files.dirname(path),
      stat: (path) => this._within(files.stat(path), 'request'),
      mkdir: (path, isRecursive) => this._within(files.mkdir(path, isRecursive), 'request'),
      createReadStream: (path, range) => files.createReadStream(path, range),
      createWriteStream: (path) => files.createWriteStream(path),
      rename: (from, to, canOverwrite) =>
        this._within(files.rename(from, to, canOverwrite), 'request'),
      copyFile: (from, to) => files.copyFile(from, to),
      unlink: (path) => this._within(files.unlink(path), 'request'),
      rmdir: (path) => this._within(files.rmdir(path), 'request'),
      readdir: (path) => this._within(files.readdir(path), 'request'),
      readFile: (path) => this._within(files.readFile(path), 'request'),
      writeFile: (path, text) => this._within(files.writeFile(path, text), 'request'),
      close: () => files.close(),
      errorClassOf: (e) => files.errorClassOf(e),
    };
  }

  /** The path of the link route, with a trailing `/`. */
  private _basePathOf(baseUrl: string): string {
    const path = new URL(baseUrl).pathname;
    return path.endsWith('/') ? path : `${path}/`;
  }

  /** The link settings, or `undefined` when the bucket has no links. */
  private _linkOf(): FsLink | undefined {
    const link = this.options.link;
    return link?.baseUrl === undefined || link.baseUrl === ''
      ? undefined
      : { baseUrl: link.baseUrl, secret: link.secret ?? '' };
  }

  /**
   * The signature of a link, base64url of an HMAC-SHA256 of the method, the bucket, the base path,
   * the full key (the prefix of the connection included), the expiry and the bound headers.
   */
  private _signatureOf(
    method: BucketLinkMethod,
    key: string,
    expires: number,
    contentType: string | undefined,
    contentDisposition: string | undefined,
  ): Buffer {
    const text = [
      method,
      this.bucketName,
      this._basePathOf(this._linkOf()?.baseUrl ?? ''),
      key,
      String(expires),
      contentType ?? '',
      contentDisposition ?? '',
    ].join('\n');
    const digest = createHmac('sha256', this._linkOf()?.secret ?? '')
      .update(text)
      .digest('base64url');
    return Buffer.from(digest);
  }

  /** The SHA-1 hex of a full key. */
  private _hashOf(key: string): string {
    return createHash('sha1').update(key).digest('hex');
  }

  /** The path of a data file: `<bucket>/<h[0..3]>/<h[3..6]>/<file>`, the file starting with `h`. */
  private _objectPathOf(native: BucketFsNative, file: string): string {
    return native.files.join(native.objects, file.slice(0, 3), file.slice(3, 6), file);
  }

  /** The data file of an object: its own, or `<hash>` for one written before 2026-11-15. */
  private _fileOf(meta: FsMeta): string {
    return meta.file ?? meta.hash;
  }

  /** Whether a data file holds a version of the key of `hash`. */
  private _isVersionOf(name: string, hash: string): boolean {
    return DATA_FILE.test(name) && (name === hash || name.startsWith(`${hash}-`));
  }

  /** The sweep options with their defaults. */
  private _sweepOf(): { maxAgeMs: number; intervalMs: number; limit: number } {
    const sweep = this.options.sweep;
    return {
      maxAgeMs: sweep?.maxAgeMs ?? DEFAULT_SWEEP_AGE_MS,
      intervalMs: sweep?.intervalMs ?? DEFAULT_SWEEP_INTERVAL_MS,
      limit: sweep?.limit ?? DEFAULT_SWEEP_LIMIT,
    };
  }

  /**
   * Records the intent of a write (`file`, the new data file) or a delete of a key, before any
   * data file moves: it names the new data file and the one the key has now, so whatever of them
   * no metadata points to in the end is deleted, by `_settle` or by the sweep.
   */
  private async _intentOf(native: BucketFsNative, key: string, file?: string): Promise<FsIntent> {
    const { files } = native;
    const current = await this._readMeta(native, key);
    const intent: FsIntent = {
      path: files.join(native.intents, `${randomUUID()}${META_SUFFIX}`),
      key,
      files: [
        ...(file === undefined ? [] : [file]),
        ...(current === undefined ? [] : [this._fileOf(current)]),
      ],
    };
    if (!this._hasIntentFolder) {
      await files.mkdir(native.intents, true);
      this._hasIntentFolder = true;
    }
    await files.writeFile(intent.path, JSON.stringify({ key, files: intent.files }));
    return intent;
  }

  /**
   * Settles an intent after its operation failed. A timeout may still finish on the file system
   * (a rename that lands later), so its intent is left to the sweep, which runs once it is older
   * than `sweep.maxAgeMs`; any other failure is settled now.
   */
  private async _settleAfter(native: BucketFsNative, intent: FsIntent, e: unknown): Promise<void> {
    if (e instanceof BucketReportedError && e.kind === BucketTimeoutError) {
      log.warn('a timed-out operation leaves its intent to the sweep', {
        bucket: this.name,
        intent: intent.path,
      });
      return;
    }
    await this._settle(native, intent);
  }

  /**
   * Settles an intent: deletes each data file of it that the metadata of its key does not point
   * to, then the intent. Versions of the key the intent does not name (a writer that lost a race)
   * are deleted when older than `sweep.maxAgeMs`, else the intent is kept for them, so a write
   * still under way is never touched. Never throws: what fails stays for the sweep.
   * @returns the number of data files deleted.
   */
  private async _settle(native: BucketFsNative, intent: FsIntent): Promise<number> {
    const { files } = native;
    try {
      const meta = await this._readMeta(native, intent.key);
      const live = meta === undefined ? undefined : this._fileOf(meta);
      let deleted = 0;
      for (const file of intent.files) {
        if (file !== live && (await files.unlink(this._objectPathOf(native, file)))) {
          deleted++;
        }
      }
      const hash = this._hashOf(intent.key);
      const folder = files.dirname(this._objectPathOf(native, hash));
      const strangers = ((await files.readdir(folder)) ?? []).filter(
        (e) =>
          e.isFile &&
          e.name !== live &&
          !intent.files.includes(e.name) &&
          this._isVersionOf(e.name, hash),
      );
      const maxAgeMs = this._sweepOf().maxAgeMs;
      const kept: string[] = [];
      for (const stranger of strangers) {
        const path = files.join(folder, stranger.name);
        const found = await files.stat(path);
        if (found !== undefined && Date.now() - found.mtime.getTime() < maxAgeMs) {
          kept.push(stranger.name);
        } else if (await files.unlink(path)) {
          deleted++;
        }
      }
      if (kept.length > 0) {
        // Written again, so the sweep looks at them once they are old enough.
        await files.writeFile(intent.path, JSON.stringify({ key: intent.key, files: kept }));
      } else {
        await files.unlink(intent.path);
      }
      return deleted;
    } catch (e) {
      log.warn('an intent is left to the sweep', e, { bucket: this.name, intent: intent.path });
      return 0;
    }
  }

  /** Starts a sweep unless one runs; its failure is logged, never thrown. */
  private _sweepInBackground(): void {
    if (!this.isConnected || this._sweeping !== undefined) {
      return;
    }
    this._sweeping = this._sweep(this.native)
      .catch((e: unknown) => {
        log.warn('the sweep of a file system bucket failed; the next one tries again', e, {
          bucket: this.name,
        });
      })
      .finally(() => {
        this._sweeping = undefined;
      });
  }

  /** The work of `sweep`. */
  private async _sweep(native: BucketFsNative): Promise<BucketFsSweepResult> {
    const { files } = native;
    const { maxAgeMs, limit } = this._sweepOf();
    let left = limit;
    let hasMore = false;
    let temporaryFiles = 0;
    let intents = 0;
    let dataFiles = 0;
    const isOld = async (path: string): Promise<boolean> => {
      const found = await files.stat(path);
      return found?.isFile === true && Date.now() - found.mtime.getTime() >= maxAgeMs;
    };
    for (const entry of (await files.readdir(native.temporary)) ?? []) {
      if (!entry.isFile) {
        continue;
      }
      if (this._isClosing) {
        break;
      }
      if (left-- <= 0) {
        hasMore = true;
        break;
      }
      const path = files.join(native.temporary, entry.name);
      if ((await isOld(path)) && (await files.unlink(path))) {
        temporaryFiles++;
      }
    }
    const pending = hasMore || this._isClosing ? [] : ((await files.readdir(native.intents)) ?? []);
    for (const entry of pending) {
      if (!entry.isFile) {
        continue;
      }
      if (this._isClosing) {
        break;
      }
      if (left-- <= 0) {
        hasMore = true;
        break;
      }
      const path = files.join(native.intents, entry.name);
      if (!(await isOld(path))) {
        continue;
      }
      const intent = this._parseIntent(path, await files.readFile(path));
      if (intent === undefined) {
        await files.unlink(path);
      } else {
        dataFiles += await this._settle(native, intent);
      }
      intents++;
    }
    const result = { temporaryFiles, intents, dataFiles, hasMore };
    if (temporaryFiles + intents + dataFiles > 0 || hasMore) {
      log.info('the sweep of a file system bucket removed leftovers', {
        bucket: this.name,
        ...result,
        limit,
        maxAgeMs,
      });
    }
    return result;
  }

  /** An intent read from its file, or `undefined` when it is not one (cut by a crash). */
  private _parseIntent(path: string, text: string | undefined): FsIntent | undefined {
    if (text === undefined) {
      return undefined;
    }
    try {
      const { key, files } = JSON.parse(text) as { key?: unknown; files?: unknown };
      if (typeof key !== 'string' || !Array.isArray(files)) {
        return undefined;
      }
      const hash = this._hashOf(key);
      const valid = files.filter(
        (f): f is string => typeof f === 'string' && this._isVersionOf(f, hash),
      );
      return { path, key, files: valid };
    } catch {
      return undefined;
    }
  }

  /** The metadata folder of key segments, each escaped as a folder. */
  private _metaFolderOf(native: BucketFsNative, segments: readonly string[]): string {
    return native.files.join(
      native.metadata,
      ...segments.map((s) => (FOLDER_TO_ESCAPE.test(s) ? `${s}~` : s)),
    );
  }

  /** The metadata file of a key: its folders escaped, its last segment with `.json`. */
  private _metaPathOf(native: BucketFsNative, key: string): string {
    const segments = key.split('/');
    const last = segments.pop() ?? key;
    return native.files.join(this._metaFolderOf(native, segments), `${last}${META_SUFFIX}`);
  }

  /** The info of an object from its metadata. */
  private _infoOf(meta: FsMeta): BucketObjectInfo {
    return {
      key: meta.key,
      size: meta.size,
      etag: meta.etag,
      lastModified: new Date(meta.lastModified),
      contentType: meta.contentType,
      ...(meta.contentDisposition === undefined
        ? {}
        : { contentDisposition: meta.contentDisposition }),
      ...(meta.cacheControl === undefined ? {} : { cacheControl: meta.cacheControl }),
      metadata: meta.metadata,
    };
  }

  /** Collects the objects under a folder of the metadata tree, recursively, with full keys. */
  private async _walk(
    native: BucketFsNative,
    segments: readonly string[],
    items: BucketListItem[],
  ): Promise<void> {
    const entries = (await native.files.readdir(this._metaFolderOf(native, segments))) ?? [];
    for (const entry of entries) {
      if (entry.isDirectory) {
        const name = ESCAPED_FOLDER.test(entry.name) ? entry.name.slice(0, -1) : entry.name;
        await this._walk(native, [...segments, name], items);
      } else if (entry.isFile && entry.name.endsWith(META_SUFFIX)) {
        const name = entry.name.slice(0, -META_SUFFIX.length);
        const meta = await this._readMeta(native, [...segments, name].join('/'));
        if (meta !== undefined) {
          items.push({
            key: meta.key,
            size: meta.size,
            etag: meta.etag,
            lastModified: new Date(meta.lastModified),
          });
        }
      }
    }
  }

  /**
   * Writes the metadata of an object: into a temporary file, then renamed into place, which
   * commits the write; without `canOverwrite` it fails when the key is an object.
   */
  private async _writeMeta(
    native: BucketFsNative,
    meta: FsMeta,
    canOverwrite: boolean,
  ): Promise<void> {
    const { files } = native;
    const target = this._metaPathOf(native, meta.key);
    const temporary = files.join(native.temporary, randomUUID());
    try {
      await files.mkdir(files.dirname(target), true);
      await files.writeFile(temporary, JSON.stringify(meta));
      await files.rename(temporary, target, canOverwrite);
    } finally {
      await files.unlink(temporary).catch(() => undefined);
    }
  }

  /** The metadata of a key, or `undefined` when it is not an object. */
  private async _readMeta(native: BucketFsNative, key: string): Promise<FsMeta | undefined> {
    const text = await native.files.readFile(this._metaPathOf(native, key));
    if (text === undefined) {
      return undefined;
    }
    try {
      const meta = JSON.parse(text) as Partial<FsMeta>;
      const isFile =
        meta.file === undefined ||
        (typeof meta.file === 'string' &&
          DATA_FILE.test(meta.file) &&
          meta.file.startsWith(String(meta.hash)));
      return meta.key === key &&
        typeof meta.hash === 'string' &&
        typeof meta.size === 'number' &&
        isFile
        ? (meta as FsMeta)
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Deletes the folders of the metadata tree a deleted file leaves empty. */
  private async _prune(native: BucketFsNative, path: string): Promise<void> {
    const { files } = native;
    let folder = files.dirname(path);
    while (folder.length > native.metadata.length && folder.startsWith(native.metadata)) {
      if (!(await files.rmdir(folder))) {
        return;
      }
      folder = files.dirname(folder);
    }
  }
}
