import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DeveloperError } from '@leyyo/core';
import {
  Bucket,
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  bucketPager,
  BucketRangeError,
  BucketSetup,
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
  type BucketSetupOptions,
  type BucketWrite,
} from '@leyyo/bucket';

/** Where the links of a file system bucket point and how they are signed. */
export interface FsLinkOptions {
  /**
   * The address of the application's route that serves the bucket, e.g.
   * `https://files.example.com/avatars`; the key follows it as the path.
   */
  readonly baseUrl: string;
  /** The secret of the HMAC signature, at least 32 characters; the same on every pod. */
  readonly secret: string;
}

/** The options of `.fs(...)`. */
export interface FsOptions {
  /**
   * The folder that holds the buckets: every bucket is a folder of its name under it, and
   * `.leyyo-meta` and `.leyyo-tmp` keep the metadata and the files being written.
   */
  readonly root: string;
  /** Signed links, served by the application's route; without them `signUrl` is refused. */
  readonly link?: FsLinkOptions;
}

/** Options a file system setup collects, by setup method. */
export interface FsSetupOptions extends BucketSetupOptions {
  readonly fs?: FsOptions;
}

/** The folders of a file system bucket: the `native` of `FsBucket`. */
export interface FsFolders {
  /** The objects, each key a file under it. */
  readonly objects: string;
  /** The metadata, a `<key>.json` file under it per object. */
  readonly metadata: string;
  /** The files being written, renamed into `objects` when complete. */
  readonly temporary: string;
}

/** A signed link that `checkLink` accepted. */
export interface FsCheckedLink {
  /** The key, without the prefix of the connection: give it to `get` or `put`. */
  readonly key: string;
  /** What the link allows. */
  readonly method: BucketLinkMethod;
  /** For `put`: the media type the upload must have. */
  readonly contentType?: string;
  /** For `get`: the `Content-Disposition` of the answer. */
  readonly contentDisposition?: string;
}

/** The setup of `FsBucket`: `.bucket(...)`, `.fs(...)`, `.attach()`. */
export class FsSetup extends BucketSetup<FsBucket, FsSetupOptions> {
  protected override readonly requiredMethods: readonly (keyof FsSetupOptions)[] = ['bucket', 'fs'];

  /** The root folder and the links. */
  fs(options: FsOptions): this {
    return this.set('fs', options);
  }
}

/** What the metadata file of an object holds. */
interface FsMeta {
  readonly etag: string;
  readonly contentType: string;
  readonly contentDisposition?: string;
  readonly cacheControl?: string;
  readonly metadata: BucketMetadata;
}

/** A failure the driver reports itself; `errorClassOf` maps it by its kind. */
class FsFailure extends Error {
  readonly kind: BucketErrorClass;

  constructor(kind: BucketErrorClass) {
    super(kind.name);
    this.kind = kind;
  }
}

/** Error codes of Node.js file calls. */
const CODES: Readonly<Record<string, BucketErrorClass>> = {
  ENOENT: BucketObjectNotFoundError,
  EEXIST: BucketConflictError,
  ENOTDIR: BucketConflictError,
  EISDIR: BucketConflictError,
  ENOTEMPTY: BucketConflictError,
  EACCES: BucketAuthenticationError,
  EPERM: BucketAuthenticationError,
  EROFS: BucketAuthenticationError,
  ENOSPC: BucketUnavailableError,
  EMFILE: BucketUnavailableError,
  ENFILE: BucketUnavailableError,
  EBUSY: BucketUnavailableError,
  EIO: BucketUnavailableError,
  ETIMEDOUT: BucketUnavailableError,
  ESTALE: BucketUnavailableError,
};

const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const META = '.leyyo-meta';
const TMP = '.leyyo-tmp';
const DEFAULT_TYPE = 'application/octet-stream';

/**
 * A folder of a disk or of a network file system (NFS, SMB) as a bucket, the classic file server:
 * `FsBucket.create('files').bucket({ name: 'uploads' }).fs({ root: '/var/data' }).attach()`.
 * Every key is a file under `<root>/<bucket>`, written into `.leyyo-tmp` and renamed into place,
 * so a reader never sees half a file; its media type, headers and metadata are a JSON file under
 * `.leyyo-meta`. A file put there by other means is an object too, typed
 * `application/octet-stream`. A key cannot be both a file and a folder (`a` and `a/b`): the
 * second write is `BucketConflictError`. Links need `.fs({ link })` and a route of the
 * application that checks them with `checkLink`.
 */
export class FsBucket extends Bucket<FsFolders> {
  private readonly _folders: FsFolders;
  private readonly _link: FsLinkOptions | undefined;

  /** The setup of a file system bucket. */
  static create(name?: string): FsSetup {
    return new FsSetup(name, (o, n) => new FsBucket(n, o));
  }

  protected constructor(name: string | undefined, options: Readonly<FsSetupOptions>) {
    super('fs', name, options.bucket);
    // attach() checks that .fs(...) was called.
    const own = options.fs ?? { root: '' };
    if (own.root === '' || !BUCKET_NAME.test(this.bucketName)) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-options',
        'A file system bucket needs a root and a bucket name of a-z, 0-9, ".", "_" and "-"',
        { bucket: this.name, option: own.root === '' ? 'root' : 'name' },
      );
    }
    if (own.link !== undefined && own.link.secret.length < 32) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-options',
        'The link secret of a file system bucket has at least 32 characters',
        { bucket: this.name, option: 'link.secret' },
      );
    }
    this._link = own.link;
    this._folders = {
      objects: join(own.root, this.bucketName),
      metadata: join(own.root, META, this.bucketName),
      temporary: join(own.root, TMP),
    };
  }

  /** Whether `.fs({ link })` was given. */
  override get hasLinks(): boolean {
    return this._link !== undefined;
  }

  /**
   * Checks a signed link for the route that serves the bucket: its path is under `baseUrl`, its
   * method is the request's, its signature is right and it has not expired. Gives the key and
   * what the link allows, or `undefined`; then answer 403.
   */
  checkLink(url: string | URL, method: BucketLinkMethod): FsCheckedLink | undefined {
    const linkOptions = this._link;
    if (linkOptions === undefined) {
      return undefined;
    }
    const base = new URL(linkOptions.baseUrl);
    const parsed = new URL(url, base);
    const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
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
    const expected = this._signatureOf(method, key, expires, contentType, contentDisposition);
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return undefined;
    }
    return {
      key,
      method,
      ...(contentType === undefined ? {} : { contentType }),
      ...(contentDisposition === undefined ? {} : { contentDisposition }),
    };
  }

  protected async open(): Promise<FsFolders> {
    await mkdir(this._folders.temporary, { recursive: true });
    return this._folders;
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected async checkBucket(native: FsFolders): Promise<void> {
    const found = await stat(native.objects).catch(() => undefined);
    if (found?.isDirectory() !== true) {
      throw new FsFailure(BucketNotFoundError);
    }
  }

  protected async createBucket(native: FsFolders): Promise<void> {
    await mkdir(native.objects, { recursive: true });
    await mkdir(native.metadata, { recursive: true });
  }

  protected async writeObject(native: FsFolders, key: string, write: BucketWrite): Promise<string> {
    const target = this._pathOf(native.objects, key);
    const temporary = join(native.temporary, randomUUID());
    const hash = createHash('md5');
    try {
      const source = write.body instanceof Readable ? write.body : Readable.from([write.body]);
      const hashing = new Transform({
        transform(chunk: Buffer, _encoding, done): void {
          hash.update(chunk);
          done(null, chunk);
        },
      });
      await pipeline(source, hashing, createWriteStream(temporary, { flags: 'wx' }));
      await mkdir(dirname(target), { recursive: true });
      if (write.canOverwrite) {
        await rename(temporary, target);
      } else {
        // link() fails when the target exists, so two writers never both win.
        await link(temporary, target);
      }
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
    const etag = hash.digest('hex');
    await this._writeMeta(native, key, {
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
    native: FsFolders,
    key: string,
    range?: BucketRange,
  ): Promise<BucketObject> {
    const info = await this.statObject(native, key);
    if (info === undefined) {
      throw new FsFailure(BucketObjectNotFoundError);
    }
    if (range !== undefined && range.start >= info.size) {
      throw new FsFailure(BucketRangeError);
    }
    const body = createReadStream(this._pathOf(native.objects, key), {
      ...(range === undefined ? {} : { start: range.start }),
      ...(range?.end === undefined ? {} : { end: range.end }),
    });
    return { info, body };
  }

  protected async statObject(
    native: FsFolders,
    key: string,
  ): Promise<BucketObjectInfo | undefined> {
    const file = await stat(this._pathOf(native.objects, key)).catch((e: unknown) => {
      if (this._codeOf(e) === 'ENOENT' || this._codeOf(e) === 'ENOTDIR') {
        return undefined;
      }
      throw e;
    });
    if (file?.isFile() !== true) {
      return undefined;
    }
    const meta = await this._readMeta(native, key);
    return {
      key,
      size: file.size,
      etag: meta?.etag ?? this._weakTagOf(file.size, file.mtimeMs),
      lastModified: file.mtime,
      contentType: meta?.contentType ?? DEFAULT_TYPE,
      ...(meta?.contentDisposition === undefined
        ? {}
        : { contentDisposition: meta.contentDisposition }),
      ...(meta?.cacheControl === undefined ? {} : { cacheControl: meta.cacheControl }),
      metadata: meta?.metadata ?? {},
    };
  }

  protected async listObjects(
    native: FsFolders,
    request: BucketListRequest,
  ): Promise<BucketListResult> {
    // Only the folder of the prefix is walked: `a/b/c` starts at `a/b`.
    const slash = request.prefix.lastIndexOf('/');
    const start = slash < 0 ? '' : request.prefix.slice(0, slash);
    const items: BucketListItem[] = [];
    await this._walk(native, start, items);
    return bucketPager.page(items, request);
  }

  protected async copyObject(
    native: FsFolders,
    from: string,
    to: string,
    canOverwrite: boolean,
  ): Promise<string> {
    const info = await this.statObject(native, from);
    if (info === undefined) {
      throw new FsFailure(BucketObjectNotFoundError);
    }
    const target = this._pathOf(native.objects, to);
    const temporary = join(native.temporary, randomUUID());
    try {
      await copyFile(this._pathOf(native.objects, from), temporary);
      await mkdir(dirname(target), { recursive: true });
      await (canOverwrite ? rename(temporary, target) : link(temporary, target));
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
    const meta = (await this._readMeta(native, from)) ?? {
      etag: info.etag,
      contentType: info.contentType,
      metadata: {},
    };
    await this._writeMeta(native, to, meta);
    return meta.etag;
  }

  protected async deleteObjects(native: FsFolders, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      await this._remove(native.objects, this._pathOf(native.objects, key));
      await this._remove(native.metadata, `${this._pathOf(native.metadata, key)}.json`);
    }
  }

  protected signLink(_native: FsFolders, key: string, request: BucketLinkRequest): Promise<string> {
    // hasLinks is checked before, so the link options exist.
    const linkOptions = this._link ?? { baseUrl: '', secret: '' };
    const short = this.prefix === undefined ? key : key.slice(this.prefix.length + 1);
    const expires = Math.floor(Date.now() / 1000) + request.expiresInSeconds;
    const signature = this._signatureOf(
      request.method,
      short,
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
    if (e instanceof FsFailure) {
      return e.kind;
    }
    const code = this._codeOf(e);
    return code === undefined ? undefined : CODES[code];
  }

  /** The signature of a link, base64url of an HMAC-SHA256. */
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
      key,
      String(expires),
      contentType ?? '',
      contentDisposition ?? '',
    ].join('\n');
    const digest = createHmac('sha256', this._link?.secret ?? '')
      .update(text)
      .digest('base64url');
    return Buffer.from(digest);
  }

  /** Collects the files under a folder of the bucket, recursively, with full keys. */
  private async _walk(native: FsFolders, folder: string, items: BucketListItem[]): Promise<void> {
    const entries = await readdir(
      folder === '' ? native.objects : this._pathOf(native.objects, folder),
      {
        withFileTypes: true,
      },
    ).catch((e: unknown) => {
      if (this._codeOf(e) === 'ENOENT' || this._codeOf(e) === 'ENOTDIR') {
        return [];
      }
      throw e;
    });
    for (const entry of entries) {
      const key = folder === '' ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory()) {
        await this._walk(native, key, items);
      } else if (entry.isFile()) {
        const info = await this.statObject(native, key);
        if (info !== undefined) {
          items.push({ key, size: info.size, etag: info.etag, lastModified: info.lastModified });
        }
      }
    }
  }

  /** Writes the metadata of an object: into a temporary file, then renamed into place. */
  private async _writeMeta(native: FsFolders, key: string, meta: FsMeta): Promise<void> {
    const target = `${this._pathOf(native.metadata, key)}.json`;
    const temporary = join(native.temporary, randomUUID());
    await mkdir(dirname(target), { recursive: true });
    await writeFile(temporary, JSON.stringify(meta));
    await rename(temporary, target);
  }

  /** The metadata of an object, or `undefined` for a file without it. */
  private async _readMeta(native: FsFolders, key: string): Promise<FsMeta | undefined> {
    const text = await readFile(`${this._pathOf(native.metadata, key)}.json`, 'utf8').catch(
      () => undefined,
    );
    if (text === undefined) {
      return undefined;
    }
    try {
      return JSON.parse(text) as FsMeta;
    } catch {
      return undefined;
    }
  }

  /** Deletes a file and the folders it leaves empty, up to the folder of the bucket. */
  private async _remove(top: string, path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (e) {
      if (this._codeOf(e) === 'ENOENT' || this._codeOf(e) === 'ENOTDIR') {
        return;
      }
      throw e;
    }
    let folder = dirname(path);
    while (folder.length > top.length && folder.startsWith(top + sep)) {
      try {
        await rmdir(folder);
      } catch {
        return;
      }
      folder = dirname(folder);
    }
  }

  /** The path of a key under a folder; the base has checked the key, so it stays inside. */
  private _pathOf(folder: string, key: string): string {
    return join(folder, ...key.split('/'));
  }

  /** An entity tag of a file without metadata, from its size and time. */
  private _weakTagOf(size: number, mtimeMs: number): string {
    return `${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}`;
  }

  /** The `code` of a Node.js error. */
  private _codeOf(e: unknown): string | undefined {
    return typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string'
      ? e.code
      : undefined;
  }
}
