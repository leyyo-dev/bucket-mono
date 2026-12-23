import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { backgroundWork, DeveloperError, logger, type HookSet, type StopWork } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketBase,
  BucketConflictError,
  bucketDigest,
  BucketInputError,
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
  type BucketMultipartStart,
  type BucketPart,
  type BucketRead,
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

/** How a write fills its temporary file. */
interface FsFill {
  /** Writes the temporary file (new, of this write alone) and gives its size and the etag. */
  run(temporary: string): Promise<{ size: number; etag: string }>;
  /** Lets go of the source when the write ends before `run`. */
  cancel(): Promise<void>;
}

/** What one sweep removed. */
export interface BucketFsSweepResult {
  /** Files in `<root>/.leyyo-tmp` older than `maxAgeMs` that were deleted. */
  readonly temporaryFiles: number;
  /** Intents older than `maxAgeMs` that were settled. */
  readonly intents: number;
  /**
   * Data files no metadata points to that were deleted: those intents name, and those of the old
   * layout (`<h>`, written before 2026-11-15) once no metadata of the bucket can point to them.
   */
  readonly dataFiles: number;
  /** Objects of the old layout (`<h>`) moved to a data file of their own (`<h>-<uuid>`). */
  readonly migratedObjects: number;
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
  /**
   * For `put`, when the link binds it: the exact size in bytes; the request's `Content-Length`
   * was checked against it, so write exactly this many bytes of the body.
   */
  readonly contentLengthBytes?: number;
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

/**
 * The pass over the old layout, which runs in steps across sweeps: first every metadata file of
 * the bucket (objects of the old layout move to a data file of their own), then every data file
 * (those of the old layout, which no metadata points to any more, are deleted).
 */
interface FsLayoutPass {
  readonly native: BucketFsNative;
  /** When the pass began; a data file of the old layout older than this less `maxAgeMs` may go. */
  readonly startedAt: number;
  /** The keys of the metadata tree still to look at; `undefined` once they are all seen. */
  keys: AsyncGenerator<string> | undefined;
  /** The files of the data tree still to look at; set once the keys are all seen. */
  data: AsyncGenerator<FsDataFile> | undefined;
  /** Whether nothing of the old layout stays: every object moved, every old data file deleted. */
  isClean: boolean;
}

/** A file of the data tree. */
interface FsDataFile {
  readonly path: string;
  /** Whether its name is the hash alone (the old layout). */
  readonly isOld: boolean;
}

/** What one step of the pass over the old layout did. */
interface FsLayoutStep {
  readonly migratedObjects: number;
  readonly dataFiles: number;
  /** Whether the pass has more to do: it stopped at the limit, or another sweep runs it now. */
  readonly hasMore: boolean;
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
// Metadata of an object of the old layout while it moves: `<h>.new` the moved metadata, which only
// one move of the key can create; `<h>.old` the metadata taken out of place for a moment.
const MOVES = '.leyyo-moves';
const MOVE_OLD = '.old';
const MOVE_NEW = '.new';
const META_SUFFIX = '.json';
// In the bucket's metadata folder once nothing of the old layout (`<h>`) is left; never a key's
// metadata, which ends with `.json`.
const LAYOUT_MARKER = '.leyyo-layout';
// A folder of the data tree: three hex digits of the hash.
const DATA_FOLDER = /^[0-9a-f]{3}$/;
// A data file of the old layout: the hash alone.
const OLD_DATA_FILE = /^[0-9a-f]{40}$/;
// A folder of the metadata tree never ends with `.json`, so it never meets the metadata file of a
// key (`a.json/b` and `a`): a key segment ending with `.json` and `~`s gets one `~` more.
const FOLDER_TO_ESCAPE = /\.json~*$/;
const ESCAPED_FOLDER = /\.json~+$/;
const DEFAULT_REQUEST_MS = 5000;
/** A request timer this late (ms) fired after the event loop was held, not the file system. */
const HELD_LATE_MS = 20;
/** How many times a request waits again after the event loop was held (bucket-320). */
const HELD_REARMS = 3;
/** The files of a multipart upload in `.leyyo-tmp` start with it. */
const PARTS = 'mp-';
/** An upload id of the driver: a UUID. */
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_DISPOSITION = 'attachment';
const DEFAULT_SWEEP_AGE_MS = 86_400_000;
const DEFAULT_SWEEP_INTERVAL_MS = 3_600_000;
const DEFAULT_SWEEP_LIMIT = 1000;
// The longest time a Node.js timer keeps; a longer interval would run at once, again and again.
const MAX_TIMER_MS = 2_147_483_647;
// A data file: the SHA-1 hex of its key, then a UUID per write (only the hash before 2026-11-15).
const DATA_FILE = /^[0-9a-f]{40}(-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/;
const log = logger.named('leyyo.bucket.BucketFs');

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
 *
 * Multipart uploads are emulated with the limits of S3 (`partLimits`): the upload is
 * `<root>/.leyyo-tmp/mp-<id>.json` (its key and headers, written again by every part), a part is
 * `mp-<id>-<number>-<tag>` there (the tag of its bytes, `bucketDigest.tagOf`: hashed on the thread
 * pool, not on the event loop), and the completion writes the parts in order as one object, then
 * deletes them. Its etag has the form of S3's of a multipart object: the MD5 of the parts' tags, a
 * dash and their count (`<md5>-3`), so the parts are hashed only once. An upload left alone longer
 * than `sweep.maxAgeMs` is swept with the other temporary files.
 */
export class BucketFs<O extends BucketFsOptions = BucketFsOptions> extends BucketBase<
  BucketFsNative,
  O
> {
  private _files: BucketFsFiles | undefined;
  private _hasIntentFolder = false;
  private _stopSweeps: StopWork | undefined;
  private _sweeping: Promise<unknown> | undefined;
  private _isClosing = false;
  private _layoutPass: FsLayoutPass | undefined;
  private _isLayoutRunning = false;
  private _isLayoutCurrent = false;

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
      this._stopSweeps = backgroundWork.every('leyyo.bucket.BucketFs.sweep', intervalMs, () => {
        this._sweepInBackground();
      });
    }
  }

  /**
   * Stops the sweep, waits for a running one (it stops after its current step) at most
   * `requestTimeoutMs`, then closes the bucket. A sweep held by a file system that does not answer
   * (a copy on a hung mount is not limited) is given up with a warning.
   */
  override async close(): Promise<void> {
    this._stopSweeps?.();
    this._stopSweeps = undefined;
    this._isClosing = true;
    const sweeping = this._sweeping;
    if (sweeping !== undefined) {
      await this._waitFor(sweeping);
    }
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
   * then answer 403. A `put` link without a media type is refused. A `put` link that binds a size
   * (`contentLengthBytes` of `signUrl`) is refused unless `contentLengthBytes`, the request's
   * `Content-Length`, is that size; a request without one (a chunked body) is refused too.
   */
  checkLink(
    url: string | URL,
    method: BucketLinkMethod,
    contentLengthBytes?: number,
  ): BucketFsCheckedLink | undefined {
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
    const length = query.get('length') ?? undefined;
    if (query.get('method') !== method || !(expires * 1000 > Date.now())) {
      return undefined;
    }
    if (method === 'put' && contentType === undefined) {
      return undefined;
    }
    if (
      length !== undefined &&
      (contentLengthBytes === undefined || length !== String(contentLengthBytes))
    ) {
      return undefined;
    }
    const full = this.prefix === undefined ? key : `${this.prefix}/${key}`;
    const expected = this._signatureOf(
      method,
      full,
      expires,
      contentType,
      contentDisposition,
      length,
    );
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return undefined;
    }
    if (method === 'put') {
      return {
        key,
        method,
        ...(contentType === undefined ? {} : { contentType }),
        ...(length === undefined ? {} : { contentLengthBytes: Number(length) }),
        headers: {},
      };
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
          connection: this.name,
          driver: this.tech,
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
          connection: this.name,
          driver: this.tech,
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
          connection: this.name,
          driver: this.tech,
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
            !(
              Number.isSafeInteger(sweep.intervalMs) &&
              sweep.intervalMs >= 0 &&
              sweep.intervalMs <= MAX_TIMER_MS
            )
          ? 'sweep.intervalMs'
          : sweep?.limit !== undefined && !(Number.isSafeInteger(sweep.limit) && sweep.limit > 0)
            ? 'sweep.limit'
            : undefined;
    if (wrongSweep !== undefined) {
      throw new DeveloperError(
        'leyyo.bucket.invalid-options',
        'A sweep option of a file system bucket is wrong',
        {
          connection: this.name,
          driver: this.tech,
          option: wrongSweep,
          hint: 'The sweep removes what failed writes leave behind; its age and its limit must be above 0, its interval 0 (no repeat) to 2147483647 (a longer timer would fire at once).',
          fix: 'Set BUCKET_FS_SWEEP_MAX_AGE_MS (86400000 by default), BUCKET_FS_SWEEP_INTERVAL_MS (3600000, 0 for none, at most 2147483647) and BUCKET_FS_SWEEP_LIMIT (1000) to whole numbers, or leave them unset.',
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
    return this._writeObject(
      native,
      key,
      write,
      this._streamFill(native, write.body, write.signal),
    );
  }

  /**
   * Writes an object from what `fill` puts into its temporary file: the data under a name of its
   * own, renamed into place, then the metadata, which is the commit.
   */
  private async _writeObject(
    native: BucketFsNative,
    key: string,
    write: Omit<BucketWrite, 'body' | 'signal'>,
    fill: FsFill,
  ): Promise<string> {
    const { files } = native;
    const hash = this._hashOf(key);
    const file = `${hash}-${randomUUID()}`;
    const target = this._objectPathOf(native, file);
    const temporary = files.join(native.temporary, randomUUID());
    let intent: FsIntent;
    try {
      intent = await this._intentOf(native, key, file);
    } catch (e) {
      await fill.cancel();
      throw e;
    }
    let etag: string;
    try {
      let size: number;
      try {
        ({ size, etag } = await fill.run(temporary));
        await files.mkdir(files.dirname(target), true);
        await files.rename(temporary, target, false);
      } finally {
        await files.unlink(temporary).catch(() => undefined);
      }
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

  /**
   * The fill of a body: its bytes through a stream into the temporary file, counted and, without
   * `knownEtag`, hashed (MD5) on the way. A chunk goes on to the file before it is hashed, in
   * slices with a turn of the event loop between them (`bucketDigest.update`), so the bytes of a
   * `put` given whole are written while they are hashed and hold no other request.
   */
  private _streamFill(
    native: BucketFsNative,
    body: BucketWrite['body'],
    signal: AbortSignal | undefined,
    knownEtag?: string,
  ): FsFill {
    const source = body instanceof Uint8Array ? ReadableStream.from([body]) : body;
    const cancel = async (): Promise<void> => {
      await source.cancel().catch(() => undefined);
    };
    return {
      cancel,
      run: async (temporary) => {
        let output: Writable;
        try {
          output = await this._ready(native.files.createWriteStream(temporary));
        } catch (e) {
          await cancel();
          throw e;
        }
        const md5 = knownEtag === undefined ? createHash('md5') : undefined;
        let size = 0;
        const counting = new Transform({
          transform(chunk: Buffer, _encoding, done): void {
            size += chunk.length;
            if (md5 === undefined) {
              done(null, chunk);
              return;
            }
            this.push(chunk);
            bucketDigest.update(md5, chunk).then(() => {
              done();
            }, done);
          },
        });
        // The upload fails where the file system stops taking bytes, never for a slow source.
        // The caller's signal destroys the streams, so the temporary file is closed and removed.
        await this.idleWrite(source, this._requestMs(), (guarded) =>
          pipeline(Readable.fromWeb(guarded), counting, output, this._signalOf(signal)),
        );
        return { size, etag: md5?.digest('hex') ?? knownEtag ?? '' };
      },
    };
  }

  /**
   * The fill of a completed upload: its parts, in order, into the temporary file. Where the file
   * system has `concat` (the local one) the bytes never pass through streams; elsewhere (SFTP)
   * the parts are read and written as a `put` of a stream is.
   */
  private _partsFill(
    native: BucketFsNative,
    paths: readonly string[],
    signal: AbortSignal | undefined,
    etag: string,
  ): FsFill {
    const { files } = native;
    if (files.concat === undefined) {
      const open = (path: string): Promise<Readable> => this._ready(files.createReadStream(path));
      const body = ReadableStream.from(
        (async function* concat(): AsyncGenerator<Uint8Array> {
          for (const path of paths) {
            for await (const chunk of await open(path)) {
              yield chunk as Uint8Array;
            }
          }
        })(),
      );
      return this._streamFill(native, body, signal, etag);
    }
    const concat = files.concat.bind(files);
    return {
      cancel: () => Promise.resolve(),
      run: async (temporary) => ({
        size: await concat(paths, temporary, {
          // Every read and write within `requestTimeoutMs`: the completion fails where the file
          // system stalls that long, never for the size of the object.
          within: (request) => this._within(request, 'copy of a part'),
          ...this._signalOf(signal),
        }),
        etag,
      }),
    };
  }

  protected async readObject(
    native: BucketFsNative,
    key: string,
    range?: BucketRange,
  ): Promise<BucketRead> {
    const meta = await this._readMeta(native, key);
    if (meta === undefined) {
      throw new BucketReportedError(BucketObjectNotFoundError, 'No metadata of the key');
    }
    if (range !== undefined && range.start >= meta.size) {
      throw new BucketReportedError(BucketRangeError, 'The range starts after the end');
    }
    const file = await this._ready(
      native.files.createReadStream(
        this._objectPathOf(native, this._fileOf(meta)),
        range === undefined
          ? undefined
          : { start: range.start, ...(range.end === undefined ? {} : { end: range.end }) },
      ),
    );
    // The bytes fail where the file system stalls, never where the reader is slow.
    return {
      info: this._infoOf(meta),
      body: this.idleRead(Readable.toWeb(file) as ReadableStream<Uint8Array>, this._requestMs()),
    };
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
    // Only the folder of the prefix is walked: `a/b/c` starts at `a/b`. The walk is in key order
    // and stops once the page and one entry more are found, so a page holds in memory only its
    // own entries and the folders on the way, never every key under the prefix. `bucketPager`
    // then cuts the page as it does for every driver that holds its keys.
    const slash = request.prefix.lastIndexOf('/');
    const start = slash < 0 ? [] : request.prefix.slice(0, slash).split('/');
    const { prefix } = request;
    const after = bucketPager.afterOf(request);
    // The group whose keys are all on a page already (or on a previous one): never read again.
    let covered =
      after !== undefined && bucketPager.groupOf(after, request) === after ? after : undefined;
    const isSkipped = (token: string, isFolder: boolean): boolean => {
      if (covered !== undefined && token.startsWith(covered)) {
        return true;
      }
      if (isFolder) {
        // A folder holds the keys that start with its token: none of the prefix, or all before
        // the cursor.
        return (
          !(token.startsWith(prefix) || prefix.startsWith(token)) ||
          (after !== undefined && after.slice(0, token.length) > token)
        );
      }
      return !token.startsWith(prefix) || (after !== undefined && token <= after);
    };
    const items: BucketListItem[] = [];
    let entries = 0;
    for await (const key of this._sortedKeys(native, start, isSkipped)) {
      const meta = await this._readMeta(native, key);
      if (meta === undefined) {
        continue;
      }
      const group = bucketPager.groupOf(key, request);
      if (group !== undefined) {
        covered = group;
        if (after !== undefined && group <= after) {
          continue;
        }
      }
      items.push({
        key: meta.key,
        size: meta.size,
        etag: meta.etag,
        lastModified: new Date(meta.lastModified),
      });
      entries += 1;
      if (entries > request.limit) {
        break;
      }
    }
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
        if (!this._isLayoutCurrent) {
          // A move of the old layout under way (`_swapMeta`): what it would put into place goes
          // first, then what it took out of place, so nothing of it comes back.
          const { old, fresh } = this._movePathsOf(native, key);
          await native.files.unlink(fresh);
          await native.files.unlink(old);
        }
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
      request.contentLengthBytes === undefined ? undefined : String(request.contentLengthBytes),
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
    if (request.contentLengthBytes !== undefined) {
      url.searchParams.set('length', String(request.contentLengthBytes));
    }
    if (request.contentDisposition !== undefined) {
      url.searchParams.set('disposition', request.contentDisposition);
    }
    url.searchParams.set('signature', signature.toString());
    return Promise.resolve(url.toString());
  }

  /**
   *
   */
  override get hasMultipart(): boolean {
    return true;
  }

  protected override async startParts(
    native: BucketFsNative,
    key: string,
    start: BucketMultipartStart,
  ): Promise<string> {
    const uploadId = randomUUID();
    await native.files.mkdir(native.temporary, true);
    await native.files.writeFile(
      this._partsPathOf(native, uploadId),
      JSON.stringify({ key, start }),
    );
    return uploadId;
  }

  protected override async writePart(
    native: BucketFsNative,
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<string> {
    const { files } = native;
    const upload = await this._partsOf(native, key, uploadId);
    const temporary = files.join(native.temporary, randomUUID());
    let etag: string;
    try {
      const output = await this._ready(files.createWriteStream(temporary));
      // The tag is hashed on the thread pool while the bytes are written. As a put, the part
      // fails where the file system stops taking bytes (or never closes the file), within
      // `requestTimeoutMs` of no progress.
      [etag] = await Promise.all([
        bucketDigest.tagOf(bytes),
        this.idleWrite(ReadableStream.from([bytes]), this._requestMs(), (guarded) =>
          pipeline(Readable.fromWeb(guarded), output, this._signalOf(signal)),
        ),
      ]);
      await files.rename(temporary, this._partPathOf(native, uploadId, partNumber, etag), true);
    } finally {
      await files.unlink(temporary).catch(() => undefined);
    }
    // Written again, so the sweep never takes an upload that still gets parts.
    await files.writeFile(this._partsPathOf(native, uploadId), JSON.stringify(upload));
    return etag;
  }

  protected override async completeParts(
    native: BucketFsNative,
    key: string,
    uploadId: string,
    parts: readonly BucketPart[],
    signal?: AbortSignal,
  ): Promise<string> {
    const { files } = native;
    const { start } = await this._partsOf(native, key, uploadId);
    const paths = parts.map((p) => this._partPathOf(native, uploadId, p.partNumber, p.etag));
    for (const [index, path] of paths.entries()) {
      const found = await files.stat(path);
      if (found?.isFile !== true || found.size !== parts[index]?.sizeBytes) {
        throw this.partFailure(key);
      }
    }
    // The etag of a multipart object in the form S3 gives it: the MD5 of the parts' tags and
    // their count, so the parts, hashed once as they came, are not hashed again (file-236).
    const digest = createHash('md5');
    for (const part of parts) {
      digest.update(Buffer.from(part.etag, 'hex'));
    }
    const etag = await this._writeObject(
      native,
      key,
      { ...start, canOverwrite: true },
      this._partsFill(native, paths, signal, `${digest.digest('hex')}-${String(parts.length)}`),
    );
    await this._dropParts(native, uploadId);
    return etag;
  }

  protected override async abortParts(
    native: BucketFsNative,
    key: string,
    uploadId: string,
  ): Promise<void> {
    if (!UPLOAD_ID.test(uploadId)) {
      return;
    }
    const raw = await native.files.readFile(this._partsPathOf(native, uploadId));
    if (raw !== undefined && (JSON.parse(raw) as { key?: unknown }).key === key) {
      await this._dropParts(native, uploadId);
    }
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

  /**
   * A request within `requestTimeoutMs`, else `BucketTimeoutError`. Only the time of the file
   * system counts (bucket-320): a timer that fires late, because other work held the event loop,
   * starts the wait again (at most `HELD_REARMS` times), and an expired timer gives way to an
   * answer that arrived meanwhile (`setImmediate` runs after the I/O callbacks of the loop's turn).
   */
  private async _within<T>(work: Promise<T>, what: string): Promise<T> {
    const ms = this._requestMs();
    if (ms === 0) {
      return work;
    }
    let timer: NodeJS.Timeout | undefined;
    let last: NodeJS.Immediate | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      const arm = (rearms: number): void => {
        const dueAt = performance.now() + ms;
        timer = setTimeout(() => {
          if (rearms > 0 && performance.now() - dueAt > HELD_LATE_MS) {
            arm(rearms - 1);
            return;
          }
          last = setImmediate(() => {
            reject(
              new BucketReportedError(
                BucketTimeoutError,
                `The ${what} took more than ${String(ms)} ms`,
              ),
            );
          });
        }, ms);
      };
      arm(HELD_REARMS);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
      clearImmediate(last);
    }
  }

  /**
   * The upload of an id, when it writes the key.
   * @throws {BucketReportedError} of `BucketInputError` for an id that is no UUID,
   * of `BucketObjectNotFoundError` when the upload is gone or writes another key.
   */
  private async _partsOf(
    native: BucketFsNative,
    key: string,
    uploadId: string,
  ): Promise<{ key: string; start: BucketMultipartStart }> {
    if (!UPLOAD_ID.test(uploadId)) {
      throw new BucketReportedError(BucketInputError, 'The upload id is not one of this driver');
    }
    const raw = await native.files.readFile(this._partsPathOf(native, uploadId));
    const upload =
      raw === undefined
        ? undefined
        : (JSON.parse(raw) as { key: string; start: BucketMultipartStart });
    if (upload?.key !== key) {
      throw new BucketReportedError(BucketObjectNotFoundError);
    }
    return upload;
  }

  /** Deletes the record and every part of an upload. */
  private async _dropParts(native: BucketFsNative, uploadId: string): Promise<void> {
    const { files } = native;
    const own = `${PARTS}${uploadId}-`;
    for (const entry of (await files.readdir(native.temporary)) ?? []) {
      if (entry.isFile && entry.name.startsWith(own)) {
        await files.unlink(files.join(native.temporary, entry.name));
      }
    }
    await files.unlink(this._partsPathOf(native, uploadId));
  }

  /** The record of an upload: `<root>/.leyyo-tmp/mp-<id>.json`. */
  private _partsPathOf(native: BucketFsNative, uploadId: string): string {
    return native.files.join(native.temporary, `${PARTS}${uploadId}${META_SUFFIX}`);
  }

  /**
   * A part of an upload: `<root>/.leyyo-tmp/mp-<id>-<number>-<tag>`, the tag 32 hex characters (of
   * `bucketDigest.tagOf`; an MD5 for a part written before 2026-12-23, which completes as it is).
   */
  private _partPathOf(
    native: BucketFsNative,
    uploadId: string,
    partNumber: number,
    etag: string,
  ): string {
    const safe = /^[0-9a-f]{32}$/.test(etag) ? etag : 'x';
    return native.files.join(
      native.temporary,
      `${PARTS}${uploadId}-${String(partNumber).padStart(5, '0')}-${safe}`,
    );
  }

  /**
   * A stream once its file is open (it emits `ready`), within `requestTimeoutMs`, else
   * `BucketTimeoutError` and the stream is destroyed. The transfer after the open fails only where
   * the file system stalls that long (`idleRead`, `idleWrite`), so a large object is never cut.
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
      // `concat` limits its own reads and writes (`within`): the whole of it has no limit.
      ...(files.concat === undefined ? {} : { concat: files.concat.bind(files) }),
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
   * the full key (the prefix of the connection included), the expiry and the bound headers. The
   * size is a line of its own only when bound, so a link signed without one keeps its signature.
   */
  private _signatureOf(
    method: BucketLinkMethod,
    key: string,
    expires: number,
    contentType: string | undefined,
    contentDisposition: string | undefined,
    length: string | undefined,
  ): Buffer {
    const text = [
      method,
      this.bucketName,
      this._basePathOf(this._linkOf()?.baseUrl ?? ''),
      key,
      String(expires),
      contentType ?? '',
      contentDisposition ?? '',
      ...(length === undefined ? [] : [length]),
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

  /** The options of `pipeline` with the caller's signal, which destroys its streams on abort. */
  private _signalOf(signal: AbortSignal | undefined): { signal?: AbortSignal } {
    return signal === undefined ? {} : { signal };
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

  /** Waits for a running sweep, at most `requestTimeoutMs` (`0`: as long as it takes). */
  private async _waitFor(sweeping: Promise<unknown>): Promise<void> {
    const ms = this._requestMs();
    if (ms === 0) {
      await sweeping;
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const isDone = await Promise.race([
      sweeping.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, ms);
      }),
    ]);
    clearTimeout(timer);
    if (!isDone) {
      log.warn('the sweep of a file system bucket did not stop in time; the bucket closes anyway', {
        bucket: this.name,
        waitedMs: ms,
      });
    }
  }

  /**
   * Starts a sweep unless one runs; its failure is logged, never thrown. The sweep is deferred work
   * of `backgroundWork`, so the stop of the application waits for one still removing files.
   */
  private _sweepInBackground(): void {
    if (!this.isConnected || this._sweeping !== undefined) {
      return;
    }
    const sweeping = this._sweep(this.native)
      .catch((e: unknown) => {
        log.warn('the sweep of a file system bucket failed; the next one tries again', e, {
          bucket: this.name,
        });
      })
      .finally(() => {
        this._sweeping = undefined;
      });
    this._sweeping = sweeping;
    backgroundWork.defer(sweeping);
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
    let migratedObjects = 0;
    if (!hasMore && !this._isClosing) {
      const step = await this._sweepLayout(native, left, maxAgeMs);
      dataFiles += step.dataFiles;
      migratedObjects = step.migratedObjects;
      hasMore = step.hasMore;
    }
    const result = { temporaryFiles, intents, dataFiles, migratedObjects, hasMore };
    if (temporaryFiles + intents + dataFiles + migratedObjects > 0 || hasMore) {
      log.info('the sweep of a file system bucket removed leftovers', {
        bucket: this.name,
        ...result,
        limit,
        maxAgeMs,
      });
    }
    return result;
  }

  /**
   * One step of the pass over the old layout, at most `limit` entries; nothing once the bucket's
   * marker says the pass is done. Objects of the old layout move to a data file of their own
   * (`_migrate`); once every metadata file was seen with none left, the data files of the old
   * layout older than the start of the pass less `maxAgeMs` are deleted (a write of the old code
   * still under way is younger), then the marker is written. A pass that leaves anything starts
   * again in a later sweep.
   */
  private async _sweepLayout(
    native: BucketFsNative,
    limit: number,
    maxAgeMs: number,
  ): Promise<FsLayoutStep> {
    let examined = 0;
    let migratedObjects = 0;
    let dataFiles = 0;
    const step = (): FsLayoutStep => ({
      migratedObjects,
      dataFiles,
      hasMore: !this._isLayoutCurrent && (this._isLayoutRunning || limit <= 0),
    });
    if (this._isLayoutCurrent || this._isLayoutRunning || limit <= 0) {
      return step();
    }
    const { files } = native;
    const marker = files.join(native.metadata, LAYOUT_MARKER);
    this._isLayoutRunning = true;
    try {
      let pass = this._layoutPass;
      if (pass?.native !== native) {
        if ((await files.stat(marker)) !== undefined) {
          this._isLayoutCurrent = true;
          return step();
        }
        pass = {
          native,
          startedAt: Date.now(),
          keys: this._metaKeys(native, []),
          data: undefined,
          isClean: !(await this._recoverMoves(native, maxAgeMs)),
        };
        this._layoutPass = pass;
      }
      while (examined < limit && !this._isClosing) {
        if (pass.keys !== undefined) {
          const next = await pass.keys.next();
          if (next.done === true) {
            pass.keys = undefined;
            pass.data = this._dataFiles(native);
            continue;
          }
          examined++;
          const meta = await this._readMeta(native, next.value);
          if (meta !== undefined && meta.file === undefined) {
            if (await this._migrate(native, meta)) {
              migratedObjects++;
            } else {
              pass.isClean = false;
            }
          }
          continue;
        }
        const next = await pass.data?.next();
        if (next === undefined || next.done === true) {
          if (pass.isClean) {
            await files.mkdir(native.metadata, true);
            await files.writeFile(marker, JSON.stringify({ layout: 'hash-uuid' }));
            this._isLayoutCurrent = true;
            log.info('nothing of the old layout is left in the bucket', { bucket: this.name });
          }
          this._layoutPass = undefined;
          break;
        }
        examined++;
        if (!next.value.isOld) {
          continue;
        }
        const found = await files.stat(next.value.path);
        if (found?.isFile !== true) {
          continue;
        }
        if (found.mtime.getTime() >= pass.startedAt - maxAgeMs) {
          // Maybe a write of the old code still under way: the next pass looks again.
          pass.isClean = false;
        } else if (await files.unlink(next.value.path)) {
          dataFiles++;
        }
      }
      return { ...step(), hasMore: this._layoutPass !== undefined };
    } catch (e) {
      // A walk that failed is over; the next sweep starts the pass again.
      this._layoutPass = undefined;
      throw e;
    } finally {
      this._isLayoutRunning = false;
    }
  }

  /**
   * Moves an object of the old layout (`<h>`) to a data file of its own, like a write of the same
   * bytes: a copy under an intent, then its metadata with `file`, then the intent settled, which
   * deletes `<h>`. A write or a delete of the key in the meantime wins (`_swapMeta`): the copy is
   * dropped.
   * @returns whether no metadata points to `<h>` any more; `false` when it still does (the move
   * failed, which is logged, or the old code wrote the key again).
   */
  private async _migrate(native: BucketFsNative, meta: FsMeta): Promise<boolean> {
    const { files } = native;
    const source = this._objectPathOf(native, meta.hash);
    if ((await files.stat(source)) === undefined) {
      // No data to keep: the object was broken before; nothing points to a file that exists.
      return true;
    }
    const file = `${meta.hash}-${randomUUID()}`;
    const target = this._objectPathOf(native, file);
    const temporary = files.join(native.temporary, randomUUID());
    let intent: FsIntent | undefined;
    try {
      intent = await this._intentOf(native, meta.key, file);
      try {
        await files.copyFile(source, temporary);
        await files.rename(temporary, target, false);
      } finally {
        await files.unlink(temporary).catch(() => undefined);
      }
      await this._swapMeta(native, meta, { ...meta, file });
      await this._settle(native, intent);
      const now = await this._readMeta(native, meta.key);
      return now === undefined || now.file !== undefined;
    } catch (e) {
      log.warn('an object of the old layout could not move; the next pass tries again', e, {
        bucket: this.name,
        key: meta.key,
      });
      if (intent !== undefined) {
        await this._settleAfter(native, intent, e);
      }
      return false;
    }
  }

  /**
   * Puts `next` in place of the metadata of an object only while it is still `meta`, so a write or
   * a delete of the key at the same moment always wins (the file systems have no compare-and-swap):
   * `next` is put aside as `<h>.new`, which only one move of the key can create; the metadata is
   * taken out of place as `<h>.old` (one atomic rename) and compared; then `next` goes into place,
   * or what was taken goes back when it changed before, both with a rename that never replaces, so
   * a write that came in the meantime stays. A delete in the meantime removes `<h>.new` and
   * `<h>.old` (`deleteObjects`), so nothing comes back; reads and deletes look at `<h>.old` while
   * the metadata is away (`_readMeta`). A move that fails while the metadata is away puts it back;
   * when even that fails, the next pass does (`_recoverMoves`).
   */
  private async _swapMeta(native: BucketFsNative, meta: FsMeta, next: FsMeta): Promise<void> {
    const { files } = native;
    const target = this._metaPathOf(native, meta.key);
    const { old, fresh } = this._movePathsOf(native, meta.key);
    const temporary = files.join(native.temporary, randomUUID());
    await files.mkdir(this._movesOf(native), true);
    try {
      await files.writeFile(temporary, JSON.stringify(next));
      if ((await this._move(files, temporary, fresh, false)) !== 'moved') {
        // Another move of the key is under way, or one left by a crash: a later pass looks again.
        return;
      }
    } finally {
      await files.unlink(temporary).catch(() => undefined);
    }
    let isAway = false;
    try {
      // `<h>.new` is this move's alone, so no other `<h>.old` of the key is in use.
      if ((await this._move(files, target, old, true)) !== 'moved') {
        return;
      }
      isAway = true;
      const taken = await this._readMetaAt(native, old, meta.key);
      const isSame =
        taken !== undefined &&
        taken.file === undefined &&
        taken.etag === meta.etag &&
        taken.lastModified === meta.lastModified;
      // `exists`: a write came in, it stays; `missing`: a delete came in, nothing comes back.
      await this._move(files, isSame ? fresh : old, target, false);
      isAway = false;
    } finally {
      if (isAway) {
        const back = await this._move(files, old, target, false).catch((e: unknown) => {
          log.warn('moved metadata could not go back; the next pass puts it back', e, {
            bucket: this.name,
            key: meta.key,
          });
          return 'failed';
        });
        isAway = back === 'failed';
      }
      await files.unlink(fresh).catch(() => undefined);
      if (!isAway) {
        await files.unlink(old).catch(() => undefined);
      }
    }
  }

  /**
   * Renames a file, telling a target that exists and a source that is gone apart from a failure.
   * A folder of the target removed in the meantime (a delete prunes empty folders) is created
   * again once.
   */
  private async _move(
    files: BucketFsFiles,
    from: string,
    to: string,
    canOverwrite: boolean,
    isRetry = false,
  ): Promise<'moved' | 'exists' | 'missing'> {
    try {
      await files.rename(from, to, canOverwrite);
      return 'moved';
    } catch (e) {
      if (files.errorClassOf(e) === BucketConflictError) {
        return 'exists';
      }
      if ((await files.stat(from)) === undefined) {
        return 'missing';
      }
      if (isRetry || (await files.stat(files.dirname(to))) !== undefined) {
        throw e;
      }
      await files.mkdir(files.dirname(to), true);
      return this._move(files, from, to, canOverwrite, true);
    }
  }

  /**
   * Settles what moves of the old layout left behind (`_swapMeta`): metadata left out of place
   * goes back unless the key was written since; moved metadata that never went into place goes
   * once older than `maxAgeMs` (a move under way is younger).
   * @returns whether metadata stays out of place (it could not go back).
   */
  private async _recoverMoves(native: BucketFsNative, maxAgeMs: number): Promise<boolean> {
    const { files } = native;
    const folder = this._movesOf(native);
    let isLeft = false;
    for (const entry of (await files.readdir(folder)) ?? []) {
      const path = files.join(folder, entry.name);
      if (!entry.isFile) {
        continue;
      }
      if (entry.name.endsWith(MOVE_NEW)) {
        const found = await files.stat(path);
        if (found !== undefined && Date.now() - found.mtime.getTime() >= maxAgeMs) {
          await files.unlink(path);
        }
        continue;
      }
      if (!entry.name.endsWith(MOVE_OLD)) {
        continue;
      }
      let key: unknown;
      try {
        ({ key } = JSON.parse((await files.readFile(path)) ?? '') as { key?: unknown });
      } catch {
        key = undefined;
      }
      const meta = typeof key === 'string' ? await this._readMetaAt(native, path, key) : undefined;
      if (meta === undefined || `${meta.hash}${MOVE_OLD}` !== entry.name) {
        // Not metadata of the bucket (cut by a crash): nothing to put back.
        await files.unlink(path);
        continue;
      }
      try {
        if (
          (await this._move(files, path, this._metaPathOf(native, meta.key), false)) === 'moved'
        ) {
          log.info('metadata left out of place by a move went back', {
            bucket: this.name,
            key: meta.key,
          });
        } else {
          await files.unlink(path);
        }
      } catch (e) {
        log.warn('metadata left out of place by a move could not go back', e, {
          bucket: this.name,
          key: meta.key,
        });
        isLeft = true;
      }
    }
    return isLeft;
  }

  /** The folder of the moves of the bucket: `<root>/.leyyo-moves/<bucket>`. */
  private _movesOf(native: BucketFsNative): string {
    return native.files.join(native.root, MOVES, this.bucketName);
  }

  /** The files of a move of a key's metadata: `<h>.old` and `<h>.new`. */
  private _movePathsOf(native: BucketFsNative, key: string): { old: string; fresh: string } {
    const folder = this._movesOf(native);
    const hash = this._hashOf(key);
    return {
      old: native.files.join(folder, `${hash}${MOVE_OLD}`),
      fresh: native.files.join(folder, `${hash}${MOVE_NEW}`),
    };
  }

  /**
   * The keys of the metadata files under a folder of the metadata tree, recursively.
   * @yields {string} a key, its segments joined with `/`.
   */
  private async *_metaKeys(
    native: BucketFsNative,
    segments: readonly string[],
  ): AsyncGenerator<string> {
    const entries = (await native.files.readdir(this._metaFolderOf(native, segments))) ?? [];
    for (const entry of entries) {
      if (entry.isDirectory) {
        const name = ESCAPED_FOLDER.test(entry.name) ? entry.name.slice(0, -1) : entry.name;
        yield* this._metaKeys(native, [...segments, name]);
      } else if (entry.isFile && entry.name.endsWith(META_SUFFIX)) {
        yield [...segments, entry.name.slice(0, -META_SUFFIX.length)].join('/');
      }
    }
  }

  /**
   * The files of the data tree (`<bucket>/<h[0..3]>/<h[3..6]>/`).
   * @yields {FsDataFile} a file with its path and whether it is of the old layout.
   */
  private async *_dataFiles(native: BucketFsNative): AsyncGenerator<FsDataFile> {
    const { files } = native;
    for (const first of (await files.readdir(native.objects)) ?? []) {
      if (!first.isDirectory || !DATA_FOLDER.test(first.name)) {
        continue;
      }
      const outer = files.join(native.objects, first.name);
      for (const second of (await files.readdir(outer)) ?? []) {
        if (!second.isDirectory || !DATA_FOLDER.test(second.name)) {
          continue;
        }
        const inner = files.join(outer, second.name);
        for (const entry of (await files.readdir(inner)) ?? []) {
          if (entry.isFile) {
            yield { path: files.join(inner, entry.name), isOld: OLD_DATA_FILE.test(entry.name) };
          }
        }
      }
    }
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

  /**
   * The keys of the metadata files under a folder of the metadata tree, recursively, in key order
   * (the order of `bucketPager`), read one folder at a time. A folder is ordered by the token of
   * each entry, its key or the key of its folder with `/`: every key under a folder starts with
   * that token and no other entry falls between them. `isSkipped` (asked again for every entry)
   * leaves out a key or a whole folder.
   * @yields {string} a key, its segments joined with `/`.
   */
  private async *_sortedKeys(
    native: BucketFsNative,
    segments: readonly string[],
    isSkipped: (token: string, isFolder: boolean) => boolean,
  ): AsyncGenerator<string> {
    const base = segments.length === 0 ? '' : `${segments.join('/')}/`;
    const entries = ((await native.files.readdir(this._metaFolderOf(native, segments))) ?? [])
      .flatMap((entry): { token: string; folder?: string }[] => {
        if (entry.isDirectory) {
          const name = ESCAPED_FOLDER.test(entry.name) ? entry.name.slice(0, -1) : entry.name;
          return [{ token: `${base}${name}/`, folder: name }];
        }
        return entry.isFile && entry.name.endsWith(META_SUFFIX)
          ? [{ token: `${base}${entry.name.slice(0, -META_SUFFIX.length)}` }]
          : [];
      })
      .sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
    for (const entry of entries) {
      if (isSkipped(entry.token, entry.folder !== undefined)) {
        continue;
      }
      if (entry.folder === undefined) {
        yield entry.token;
      } else {
        yield* this._sortedKeys(native, [...segments, entry.folder], isSkipped);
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
    if (
      !canOverwrite &&
      !this._isLayoutCurrent &&
      (await files.stat(this._movePathsOf(native, meta.key).old)) !== undefined
    ) {
      // The object is out of place for a moment while it moves (`_swapMeta`): it exists.
      throw new BucketReportedError(BucketConflictError, 'The key is an object');
    }
    const temporary = files.join(native.temporary, randomUUID());
    try {
      await files.mkdir(files.dirname(target), true);
      await files.writeFile(temporary, JSON.stringify(meta));
      await files.rename(temporary, target, canOverwrite);
    } finally {
      await files.unlink(temporary).catch(() => undefined);
    }
  }

  /**
   * The metadata of a key, or `undefined` when it is not an object. Until the old layout is gone,
   * metadata a move took out of place for a moment (`_swapMeta`) is found too.
   */
  private async _readMeta(native: BucketFsNative, key: string): Promise<FsMeta | undefined> {
    const path = this._metaPathOf(native, key);
    const meta = await this._readMetaAt(native, path, key);
    if (meta !== undefined || this._isLayoutCurrent) {
      return meta;
    }
    // Out of place, or already back (or replaced) once the move ended.
    const away = await this._readMetaAt(native, this._movePathsOf(native, key).old, key);
    return away ?? (await this._readMetaAt(native, path, key));
  }

  /** The metadata of a key in a file, or `undefined` when it is missing or not of the key. */
  private async _readMetaAt(
    native: BucketFsNative,
    path: string,
    key: string,
  ): Promise<FsMeta | undefined> {
    const text = await native.files.readFile(path);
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
