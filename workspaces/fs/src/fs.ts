import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DeveloperError, type HookSet } from '@leyyo/core';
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
}

/** The link settings of a bucket that has links. */
interface FsLink {
  readonly baseUrl: string;
  readonly secret: string;
}

const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const META = '.leyyo-meta';
const TMP = '.leyyo-tmp';
const META_SUFFIX = '.json';
// A folder of the metadata tree never ends with `.json`, so it never meets the metadata file of a
// key (`a.json/b` and `a`): a key segment ending with `.json` and `~`s gets one `~` more.
const FOLDER_TO_ESCAPE = /\.json~*$/;
const ESCAPED_FOLDER = /\.json~+$/;
const DEFAULT_REQUEST_MS = 5000;
const DEFAULT_DISPOSITION = 'attachment';

/**
 * A folder of a disk or of a network file system (NFS, SMB, a Kubernetes volume) as a bucket:
 * `BucketFs.create().configure(BUCKET_FS_CONFIG).attach()` reads `BUCKET_FS_*`,
 * `BucketFs.create('files').configure({ name: 'uploads', root: '/var/data' }).attach()` takes the
 * options. The root is mounted by the platform and never created by the driver; the start fails
 * when it is missing, not a directory or not writable, and with `requireMount` when it is not a
 * mount point.
 *
 * An object lives at `<root>/<bucket>/<h[0..3]>/<h[3..6]>/<h>`, `h` the SHA-1 hex of its full key,
 * written into `<root>/.leyyo-tmp` and renamed into place, so a reader never sees half a file.
 * Its key, size, media type, headers and metadata are `<root>/.leyyo-meta/<bucket>/<key>.json`,
 * written after the object; the metadata file makes the object, so `list` walks that tree and a
 * file put into the bucket folder by other means is not an object. Links need `link` in the
 * options and a route of the application that checks them with `checkLink`.
 */
export class BucketFs<O extends BucketFsOptions = BucketFsOptions> extends BucketBase<
  BucketFsNative,
  O
> {
  private _files: BucketFsFiles | undefined;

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
    const files = this._timedFiles(await this.openFiles());
    this._files = files;
    return {
      files,
      root,
      objects: files.join(root, this.bucketName),
      metadata: files.join(root, META, this.bucketName),
      temporary: files.join(root, TMP),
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
    const target = this._objectPathOf(native, hash);
    const temporary = files.join(native.temporary, randomUUID());
    const md5 = createHash('md5');
    let size = 0;
    const source = write.body instanceof Readable ? write.body : Readable.from([write.body]);
    try {
      let output: Writable;
      try {
        output = await this._ready(files.createWriteStream(temporary));
      } catch (e) {
        source.destroy();
        throw e;
      }
      const counting = new Transform({
        transform(chunk: Buffer, _encoding, done): void {
          md5.update(chunk);
          size += chunk.length;
          done(null, chunk);
        },
      });
      await pipeline(source, counting, output);
      await files.mkdir(files.dirname(target), true);
      await files.rename(temporary, target, write.canOverwrite);
    } finally {
      await files.unlink(temporary).catch(() => undefined);
    }
    const etag = md5.digest('hex');
    await this._writeMeta(native, {
      key,
      hash,
      size,
      lastModified: new Date().toISOString(),
      etag,
      contentType: write.contentType,
      ...(write.contentDisposition === undefined
        ? {}
        : { contentDisposition: write.contentDisposition }),
      ...(write.cacheControl === undefined ? {} : { cacheControl: write.cacheControl }),
      metadata: write.metadata,
    });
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
        this._objectPathOf(native, meta.hash),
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
    const target = this._objectPathOf(native, hash);
    const temporary = files.join(native.temporary, randomUUID());
    try {
      await files.copyFile(this._objectPathOf(native, meta.hash), temporary);
      await files.mkdir(files.dirname(target), true);
      await files.rename(temporary, target, canOverwrite);
    } finally {
      await files.unlink(temporary).catch(() => undefined);
    }
    await this._writeMeta(native, {
      ...meta,
      key: to,
      hash,
      lastModified: new Date().toISOString(),
    });
    return meta.etag;
  }

  protected async deleteObjects(native: BucketFsNative, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      // The metadata first: an object without it is no longer an object.
      const metaPath = this._metaPathOf(native, key);
      if (await native.files.unlink(metaPath)) {
        await this._prune(native, metaPath);
      }
      await native.files.unlink(this._objectPathOf(native, this._hashOf(key)));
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

  /** The time one request may take: `requestTimeoutMs`, 5 seconds by default. */
  private _requestMs(): number {
    return this.options.requestTimeoutMs ?? DEFAULT_REQUEST_MS;
  }

  /** A request within `requestTimeoutMs`, else `BucketTimeoutError`. */
  private async _within<T>(work: Promise<T>, what: string): Promise<T> {
    const ms = this._requestMs();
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

  /** The path of an object: `<bucket>/<h[0..3]>/<h[3..6]>/<h>`. */
  private _objectPathOf(native: BucketFsNative, hash: string): string {
    return native.files.join(native.objects, hash.slice(0, 3), hash.slice(3, 6), hash);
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

  /** Writes the metadata of an object: into a temporary file, then renamed into place. */
  private async _writeMeta(native: BucketFsNative, meta: FsMeta): Promise<void> {
    const { files } = native;
    const target = this._metaPathOf(native, meta.key);
    const temporary = files.join(native.temporary, randomUUID());
    try {
      await files.mkdir(files.dirname(target), true);
      await files.writeFile(temporary, JSON.stringify(meta));
      await files.rename(temporary, target, true);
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
      return meta.key === key && typeof meta.hash === 'string' && typeof meta.size === 'number'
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
