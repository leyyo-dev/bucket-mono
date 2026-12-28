import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import {
  BaseError,
  config,
  type ConnectionDirection,
  connections,
  DeveloperError,
  logger,
  networkErrors,
  ServiceUnavailableError,
  sourceHookTool,
  sourceSettings,
  transportPolicy,
  type TransportInsecure,
  type TransportTls,
  type ErrorParams,
  type HookSet,
  type SourceSettings,
} from '@leyyo/core';
import { BucketConflictError } from './bucket-conflict.error.ts';
import { BucketInputError } from './bucket-input.error.ts';
import { BucketObjectNotFoundError } from './bucket-object-not-found.error.ts';
import { BucketObjectTooLargeError } from './bucket-object-too-large.error.ts';
import { BucketReportedError } from './bucket-reported.error.ts';
import { BucketStorageError } from './bucket-storage.error.ts';
import { BucketTimeoutError } from './bucket-timeout.error.ts';
import { BucketUnavailableError } from './bucket-unavailable.error.ts';
import type { BucketConnectionScope } from './bucket-connection-scope.ts';
import { BucketConfig } from './config/bucket.config.ts';
import { bucketHooks, type BucketHook } from './hooks.ts';
import { BodyStream } from './body-stream.ts';
import { IdleGuard, UnreadGuard } from './idle-guard.ts';
import { bucketMetrics, type BucketOperation } from './metrics.ts';
import type { BucketAuthenticationError } from './bucket-authentication.error.ts';
import type { BucketFullError } from './bucket-full.error.ts';
import type { BucketNotFoundError } from './bucket-not-found.error.ts';
import type { BucketQuotaError } from './bucket-quota.error.ts';
import type { BucketRangeError } from './bucket-range.error.ts';
import { FQN } from './leyyo/namespace.ts';

/** One of the error classes of the package; a driver maps the errors of its library to them. */
export type BucketErrorClass =
  | typeof BucketUnavailableError
  | typeof BucketAuthenticationError
  | typeof BucketTimeoutError
  | typeof BucketQuotaError
  | typeof BucketNotFoundError
  | typeof BucketObjectNotFoundError
  | typeof BucketConflictError
  | typeof BucketRangeError
  | typeof BucketInputError
  | typeof BucketObjectTooLargeError
  | typeof BucketFullError
  | typeof BucketStorageError;

/**
 * What `put` writes: text (UTF-8), bytes, a web stream, an async iterable of bytes, or a Node.js
 * stream (`Readable`, also when it gives text chunks).
 */
export type BucketBody =
  string | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Readable;

/**
 * The user metadata of an object. Names are lowercase letters, digits and `_`, starting with a
 * letter (what every storage keeps as it is); values are printable ASCII; 2 KB in all.
 */
export type BucketMetadata = Readonly<Record<string, string>>;

/** How `put` writes an object. */
export interface BucketPutOptions {
  /** The media type; `application/octet-stream` when missing. */
  readonly contentType?: string;
  /** The `Content-Disposition` the storage gives back, e.g. `attachment; filename="a.pdf"`. */
  readonly contentDisposition?: string;
  /** The `Cache-Control` the storage gives back. */
  readonly cacheControl?: string;
  /** The user metadata. */
  readonly metadata?: BucketMetadata;
  /**
   * Whether an existing object of the key is replaced; `true` by default. With `false` the write
   * fails with `BucketConflictError` when the key exists; it needs a text or bytes body, not a
   * stream. Atomic only where `isPutCreateAtomic` of the connection says so: elsewhere the key is
   * checked first, and two writers at the same moment may both win.
   */
  readonly canOverwrite?: boolean;
  /**
   * Stops the write: the call rejects at once with the signal's reason, and the driver passes the
   * signal to its library's call where the library takes one, so the request is cut instead of
   * left running (see `BucketCallOptions`).
   */
  readonly signal?: AbortSignal;
}

/**
 * The options of `putPart` and `completeMultipart`: a signal that stops the call. An aborted call
 * rejects at once with the signal's reason (never mapped to an error class); the driver passes the
 * signal on to its library where the library takes one (the S3 SDK's `abortSignal`, Azure's
 * `abortSignal`, the streams of the file system, SFTP, GCS and GridFS), so the request is cut. A
 * request the storage had already taken whole may still take effect: a part written again under
 * its number replaces it, and an upload never completed holds it until `abortMultipart`.
 */
export interface BucketCallOptions {
  /** Stops the call; its reason is what the call rejects with. */
  readonly signal?: AbortSignal;
}

/** What `put` and `copy` give back. */
export interface BucketPutResult {
  /** The key, without the prefix of the connection. */
  readonly key: string;
  /** The entity tag of the written object, without quotes. */
  readonly etag: string;
}

/** What the storage knows of an object. */
export interface BucketObjectInfo {
  /** The key, without the prefix of the connection. */
  readonly key: string;
  /** The size in bytes, of the whole object also when a range was read. */
  readonly size: number;
  /** The entity tag, without quotes; it changes when the content changes. */
  readonly etag: string;
  /** When the object was last written. */
  readonly lastModified: Date;
  /** The media type. */
  readonly contentType: string;
  /** The `Content-Disposition` given at `put`. */
  readonly contentDisposition?: string;
  /** The `Cache-Control` given at `put`. */
  readonly cacheControl?: string;
  /** The user metadata given at `put`. */
  readonly metadata: BucketMetadata;
}

/** A part of an object, by byte positions; `end` is included and the object's end when missing. */
export interface BucketRange {
  /** The first byte, from 0. */
  readonly start: number;
  /** The last byte, included. */
  readonly end?: number;
}

/** How `get` reads an object. */
export interface BucketGetOptions {
  /** Only these bytes. */
  readonly range?: BucketRange;
}

/** How `read` reads an object into memory. */
export interface BucketReadOptions {
  /**
   * The most bytes it buffers, a whole number above 0; 64 MiB by default. A larger object is
   * refused with `BucketObjectTooLargeError` before more than this is buffered; stream it with
   * `get` instead.
   */
  readonly maxBytes?: number;
}

/** An object being read: what the storage knows of it and its content as a stream. */
export interface BucketObject {
  /** What the storage knows of the object. */
  readonly info: BucketObjectInfo;
  /** The content as a web stream; read it to the end or cancel it. */
  readonly body: ReadableStream<Uint8Array>;
  /**
   * The content as a Node.js stream, for Node.js code (`pipeline`, `res.pipe`); read it to the end
   * or destroy it. It takes over `body`, so read one of the two; every call gives the same stream.
   */
  nodeStream(): Readable;
}

/** What a driver reads: what the storage knows of an object and its content as a web stream. */
export interface BucketRead {
  /** What the storage knows of the object; its key is full. */
  readonly info: BucketObjectInfo;
  /** The content; Node.js streams of a library become web streams with `Readable.toWeb`. */
  readonly body: ReadableStream<Uint8Array>;
  /**
   * Whether the library decodes the content (an object stored with `Content-Encoding: gzip`), so
   * the body has another length than `info.size`; without it a body that ends early fails.
   */
  readonly isDecoded?: boolean;
}

/** How `list` lists objects. */
export interface BucketListOptions {
  /** Only keys that start with it, e.g. `images/`. */
  readonly prefix?: string;
  /**
   * Groups the keys that have it after the prefix into `prefixes` (folders), e.g. `/`; without it
   * every key is listed.
   */
  readonly delimiter?: string;
  /** How many objects at most, 1 to 1000; 1000 by default, a value outside is corrected. */
  readonly limit?: number;
  /** Where the previous page stopped: its `cursor`. */
  readonly cursor?: string;
}

/** An object in a list. */
export interface BucketListItem {
  /** The key, without the prefix of the connection. */
  readonly key: string;
  /** The size in bytes. */
  readonly size: number;
  /** The entity tag, without quotes. */
  readonly etag: string;
  /** When the object was last written. */
  readonly lastModified: Date;
}

/** A page of a list. */
export interface BucketListResult {
  /** The objects, in key order. */
  readonly items: BucketListItem[];
  /** The groups of keys under the delimiter, each ending with it; empty without a delimiter. */
  readonly prefixes: string[];
  /** Where to go on: give it to the next `list`; missing on the last page. */
  readonly cursor?: string;
}

/** How `copy` copies an object. */
export interface BucketCopyOptions {
  /**
   * Whether an existing object of the target key is replaced; `true` by default. `false` is atomic
   * only where `isCopyCreateAtomic` of the connection says so.
   */
  readonly canOverwrite?: boolean;
  /** Stops the copy, as the signal of `put` does (`BucketCallOptions`). */
  readonly signal?: AbortSignal;
}

/** What a signed link lets its holder do: read the object or write it. */
export type BucketLinkMethod = 'get' | 'put';

/**
 * How `signUrl` signs a link. A link never lets its holder choose what a browser does with the
 * object: a `put` link binds the media type of the upload (`application/octet-stream` when none is
 * given), and a `get` link answers with `Content-Disposition: attachment` unless the caller asks
 * for another one (e.g. `inline`), so an uploaded HTML or SVG file is downloaded, not rendered.
 */
export interface BucketSignOptions {
  /** `get` (read) by default, or `put` (write). */
  readonly method?: BucketLinkMethod;
  /** How long the link is valid, 1 to 604800 (7 days); `linkTtlSeconds` of the bucket by default. */
  readonly expiresInSeconds?: number;
  /**
   * For `put`: the media type the upload must have; `application/octet-stream` by default (Azure
   * cannot bind it, see its README).
   */
  readonly contentType?: string;
  /**
   * For `put`: the exact size in bytes the upload must have, so the holder cannot write more (or
   * less) than it declared; any size when missing. A whole number from 0. Only a driver with
   * `canBindSize` binds it; Azure cannot (see its README), and `signUrl` refuses it there.
   */
  readonly contentLengthBytes?: number;
  /**
   * For `get`: the `Content-Disposition` of the answer; `attachment` by default. Give `inline`
   * only for a media type that is safe to render (not HTML or SVG of a user).
   */
  readonly contentDisposition?: string;
}

/** What a driver writes: the body and the options of `put`, completed and checked. */
export interface BucketWrite {
  /**
   * Bytes or a web stream; text is already bytes, and every stream the caller gave (an async
   * iterable, a Node.js stream) is a web stream here. A library that needs a Node.js stream gets
   * `Readable.fromWeb(body)`.
   */
  readonly body: Uint8Array | ReadableStream<Uint8Array>;
  /** The media type. */
  readonly contentType: string;
  /** The `Content-Disposition`. */
  readonly contentDisposition?: string;
  /** The `Cache-Control`. */
  readonly cacheControl?: string;
  /** The user metadata, checked. */
  readonly metadata: BucketMetadata;
  /** Whether an existing object is replaced; `false` only with a bytes body. */
  readonly canOverwrite: boolean;
  /** The caller's signal, for the library's call where it takes one. */
  readonly signal?: AbortSignal;
}

/** What a driver lists: the full prefix and the corrected limit. */
export interface BucketListRequest {
  /** The prefix, the one of the connection included; empty for every key. */
  readonly prefix: string;
  /** The delimiter, when given. */
  readonly delimiter?: string;
  /** 1 to 1000. */
  readonly limit: number;
  /** The cursor of the previous page. */
  readonly cursor?: string;
}

/** What a driver signs: the options of `signUrl`, completed. */
export interface BucketLinkRequest {
  /** `get` or `put`. */
  readonly method: BucketLinkMethod;
  /** 1 to 604800. */
  readonly expiresInSeconds: number;
  /** For `put`, always set: the media type the upload must have. */
  readonly contentType?: string;
  /** For `put`, when given: the exact size in bytes the upload must have. */
  readonly contentLengthBytes?: number;
  /** For `get`, always set: the `Content-Disposition` of the answer (`attachment` by default). */
  readonly contentDisposition?: string;
}

/**
 * The options of `startMultipart`: those of `put` but `canOverwrite`; the completed upload always
 * writes its key.
 */
export type BucketMultipartOptions = Omit<BucketPutOptions, 'canOverwrite'>;

/**
 * A multipart upload begun by `startMultipart`: its key and the storage's id of it. Both are plain
 * text, so a caller may keep them and go on from another process.
 */
export interface BucketMultipart {
  /** The key of the object the upload writes, without the prefix of the connection. */
  readonly key: string;
  /** The id the storage gave the upload. */
  readonly uploadId: string;
}

/** A part written by `putPart`; `completeMultipart` takes the parts in the order of the object. */
export interface BucketPart {
  /** The number of the part, from 1; the parts are put together in its order. */
  readonly partNumber: number;
  /** The entity tag of the part, as the storage gave it. */
  readonly etag: string;
  /** The size of the part. */
  readonly sizeBytes: number;
}

/** The limits of the parts of a driver (`partLimits`). */
export interface BucketPartLimits {
  /** The smallest size of a part but the last one. */
  readonly minPartBytes: number;
  /** The largest size of a part. */
  readonly maxPartBytes: number;
  /** The most parts of one upload; part numbers run from 1 to it. */
  readonly maxParts: number;
}

/** What a driver gets to start a multipart upload: the options of `startMultipart`, completed. */
export interface BucketMultipartStart {
  readonly contentType: string;
  readonly contentDisposition?: string;
  readonly cacheControl?: string;
  readonly metadata: BucketMetadata;
}

/** The name of a bucket connection created without one. */
export const BUCKET_DEFAULT_NAME = 'main';

/** The options every driver shares; a driver's options extend them. */
export interface BucketOptions {
  /**
   * The bucket in the storage: an S3 or GCS bucket, an Azure container, a folder under the root of
   * the file system driver. Every driver requires it; the memory bucket takes the connection's
   * name without it.
   */
  readonly name?: string | undefined;
  /**
   * A folder inside the bucket the connection works in, e.g. `tenants/acme`: every key is written
   * under it and read back without it, so several connections share one bucket.
   */
  readonly prefix?: string | undefined;
  /**
   * Whether the bucket is created at bootstrap when it does not exist; `false` by default. A
   * connection with it opens at start, whatever `eager` and `BUCKET_EAGER` say. Never with
   * `connectionScope` `request`: a developer error (`leyyo.bucket.create-request`).
   */
  readonly shouldCreate?: boolean | undefined;
  /**
   * Whether the connection opens at start. Off by default (on for the memory bucket): it opens on
   * its first call, so its driver loads its library and connects only then, and a wrong secret
   * shows there. Its config is still read and checked at start. `BUCKET_EAGER` wins over it.
   */
  readonly eager?: boolean | undefined;
  /** How long a signed link stays valid when `signUrl` is given no time; 3600 by default. */
  readonly linkTtlSeconds?: number | undefined;
  /**
   * How long one request to the storage may take, or a stream may stall: 5 minutes by default (5
   * seconds for the file system and SFTP drivers); `0` turns the limit off.
   */
  readonly requestTimeoutMs?: number | undefined;
  /**
   * How long the body of `get` may go unread (no bytes taken by its reader) before it fails with
   * `BucketTimeoutError` and gives back what holds it open (a connection, a file, a cursor):
   * 60 seconds by default; `0` turns it off. A reader that keeps taking bytes, however slowly, is
   * never cut.
   */
  readonly downloadIdleTimeoutMs?: number | undefined;
  /**
   * How long the client of the connection lives: `process` (default), one client for the process;
   * `request`, one client per request, only on a driver that runs per request
   * (`connectionScopes`), else a developer error (`leyyo.bucket.unsupported-scope`). Given in code
   * only: no driver config reads it, as it follows the runtime, not the deployment.
   * It never opens at start: with `eager: true` or `BUCKET_EAGER=true` the request scope is a
   * developer error (`leyyo.bucket.eager-request`), with `shouldCreate: true` too
   * (`leyyo.bucket.create-request`).
   */
  readonly connectionScope?: BucketConnectionScope | undefined;
  /**
   * The exception of the connection from the transport policy of `@leyyo/core` (`transportPolicy`,
   * common-1660): an address of the driver that leaves the machine without verified TLS (an
   * `http://` base URL or endpoint off loopback) is refused at attach, or at start for a config,
   * unless the connection has `insecure: { reason }` (`BUCKET_<DRIVER>_INSECURE_REASON`). The
   * reason is required in `staging` and `production`; every exception is warned about once and
   * listed in the health output (`transport-exceptions`).
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * An address a driver opens, as it reports it to the transport policy of `@leyyo/core`
 * (`transportOf`).
 */
export interface BucketTransport {
  /** The URL or `host[:port]` the driver connects to, after its defaults. */
  readonly address: string;
  /**
   * How it is protected as the driver opens it; read from the scheme when missing: `https:` (and
   * `wss:`) is `verified`, anything else `none`.
   */
  readonly tls?: TransportTls | undefined;
  /** Whether it carries credentials (a key, a token, a signature); `true` when missing. */
  readonly hasCredentials?: boolean | undefined;
}

/**
 * Where a connection takes its settings from, given by its setup: the options themselves, or the
 * config section to read them from at bootstrap (`SourceSettings` of `@leyyo/core`).
 */
export type BucketSettings<O extends object, C extends object> = SourceSettings<O, C>;

/**
 * What only the packages of leyyo use of a connection (`nam.1.6`).
 * @internal
 */
export interface BucketBaseLeyyo<O> {
  /** The options of the connection, read from its config on the first call (after the load). */
  options(): O;
  /** What `.native(...)` gave the driver; `undefined` without it. */
  readonly library: unknown;
  /**
   * Whether the connection opens at start: with `shouldCreate`, else `BUCKET_EAGER`, else its own
   * `eager`, else the driver's default (`defaultEager`). Reads its options (after the config load).
   */
  isEager(): boolean;
}

/**
 * A connection of another repo's driver that a bucket driver builds on (`dsr.5`): its name, its
 * options and what `.native(...)` gave it.
 */
export interface BucketRoot {
  /** The name of the connection in its own pool. */
  readonly name: string;
  /** Its options, resolved after the config is loaded, and its `.native(...)`. */
  readonly $leyyo: { options(): object; readonly library: unknown };
}

const log = logger.named(FQN.of('BucketBase'));

/**
 * The values of options as plain data, to compare them: no class, no `undefined` field and no
 * empty object, so options given in code and a config read from the environment compare equal.
 */
const plain = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(plain);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    const inner = plain(field);
    const isEmpty = typeof inner === 'object' && inner !== null && Object.keys(inner).length === 0;
    if (inner !== undefined && !isEmpty) {
      out[key] = inner;
    }
  }
  return out;
};

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const METADATA_NAME = /^[a-z][a-z0-9_]*$/;
const PRINTABLE = /^[\x20-\x7e]*$/;
// eslint-disable-next-line no-control-regex -- a key must not hold control characters
const CONTROL = /[\x00-\x1f\x7f]/;
const MAX_KEY_BYTES = 1024;
const MAX_METADATA_BYTES = 2048;
const MAX_LINK_SECONDS = 604_800;
const MAX_LIST = 1000;
const DEFAULT_TYPE = 'application/octet-stream';
const DEFAULT_LINK_SECONDS = 3600;
/**
 * The time limit of one request without `requestTimeoutMs` (`dsr.10.3`): a ceiling that only stops
 * a stalled storage, never a slow but working one.
 */
const DEFAULT_REQUEST_MS = 300_000;
/** How long a download may go unread without `downloadIdleTimeoutMs`. */
const DEFAULT_DOWNLOAD_IDLE_MS = 60_000;
/** The longest time a Node.js timer keeps; a longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** The scopes of a driver that opens one client for the process. */
const PROCESS_SCOPE: readonly BucketConnectionScope[] = Object.freeze(['process']);
const DEFAULT_DISPOSITION = 'attachment';
const DEFAULT_READ_BYTES = 64 * 1024 * 1024;
/** The limits of the parts of S3, the default of a driver with multipart uploads. */
const S3_PART_LIMITS: BucketPartLimits = Object.freeze({
  minPartBytes: 5 * 1024 * 1024,
  maxPartBytes: 5 * 1024 * 1024 * 1024,
  maxParts: 10_000,
});

/**
 * A named connection to one bucket of an object storage. Drivers extend it; it opens on its first
 * call (at bootstrap when it is eager or has `shouldCreate`) and the lifecycle closes it at
 * shutdown. Every key is checked the same way for every driver: not
 * empty, at most 1024 bytes, no leading or trailing `/`, no empty, `.` or `..` segment, no `\`
 * and no control characters.
 */
export abstract class BucketBase<
  N = unknown,
  O extends BucketOptions = BucketOptions,
  C extends object = O,
> {
  /**
   * The setup of the connection `main`, configured: `{Driver}.configure({ ... })`. The steps after
   * it (`.native(...)`, `.hook(...)`) chain; `.attach()` is optional: it builds the connection there
   * and returns it, else the connection is built when the application starts.
   */
  static configure<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    value: Parameters<S['configure']>[0],
  ): S {
    return this.create().configure(value);
  }

  /** The setup of a connection with a name, configured next: `{Driver}.named('reports').configure({ ... })`. */
  static named<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    name: string,
  ): Pick<S, 'configure'> {
    const setup = this.create(name);
    return { configure: (value) => setup.configure(value) };
  }

  /**
   * What the driver does with its storage: `outbound`, it only makes calls; nothing inbound is
   * mounted on a bucket. Read by `BucketHost` to decide when the connection opens
   * (`connections.start` of `@leyyo/core`).
   */
  static direction: ConnectionDirection = 'outbound';

  /**
   * Whether a connection of the driver opens at start when neither its own `eager` (option or key)
   * nor `BUCKET_EAGER` says: off, so it opens on its first call. The memory bucket says `true`: it
   * loads no library and opens nothing real, so its `native` reads right after the start;
   * `eager: false` still makes it open on its first call.
   */
  static defaultEager = false;

  /** The name of the connection, unique among the buckets of the process. */
  readonly name: string;
  /** The driver, e.g. `s3`. */
  readonly tech: string;
  private readonly _bucketSettings: BucketSettings<O, C>;
  private readonly _bucketLibrary: unknown;
  /** The connection's own hooks, from `.hook(...)` of its setup. */
  private readonly _bucketHooks: HookSet<BucketHook> | undefined;
  private _bucketResolved: O | undefined;
  private _bucketPrefix: string | undefined;
  private _bucketLeyyo: BucketBaseLeyyo<O> | undefined;
  private _native: N | undefined;
  /** The operations `_warnCheckedCreate` warned of. */
  private readonly _checkedCreates = new Set<'put' | 'copy'>();
  /** The open in flight, so a second `connect` shares it and `close` waits for it. */
  private _connecting: Promise<void> | undefined;
  /** When the connection opened, epoch milliseconds, for the `closed` hook. */
  private _bucketOpenedAt = 0;
  /** The connection of another driver it shares (`dsr.5.5`), recorded by `shareOf`. */
  private _bucketShared: { readonly area: string; readonly name: string } | undefined;

  /**
   * Takes the driver, the name, where the settings come from and what `.native(...)` gave,
   * and the hooks `.hook(...)` gave. Options given in code are checked here; a config when it is
   * read.
   * @throws {DeveloperError} `leyyo.bucket.invalid-name`, `leyyo.bucket.unsupported-scope`,
   * `leyyo.bucket.eager-request`, `leyyo.bucket.create-request`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    settings: BucketSettings<O, C>,
    library?: unknown,
    hooks?: HookSet<BucketHook>,
  ) {
    const given = name ?? BUCKET_DEFAULT_NAME;
    if (!NAME.test(given)) {
      throw new DeveloperError('leyyo.bucket.invalid-name', 'A bucket name is kebab-case', {
        name: given,
        hint: 'A connection name is a lookup key, a config prefix part (BUCKET_S3_<NAME>_*) and a metric label; kebab-case keeps it one form everywhere.',
        fix: `Give the setup a kebab-case name: ${this.constructor.name}.named('user-avatars').configure(...), or ${this.constructor.name}.configure(...) for main.`,
      });
    }
    this.tech = tech;
    this.name = given;
    this._bucketSettings = settings;
    this._bucketLibrary = library;
    this._bucketHooks = hooks;
    if ('options' in settings) {
      this._checkScope(settings.options);
      this._reportTransport(settings.options);
    }
  }

  /**
   * The view of the connection for the packages of leyyo.
   * @internal
   */
  get $leyyo(): BucketBaseLeyyo<O> {
    this._bucketLeyyo ??= {
      options: () => this.resolved(),
      library: this._bucketLibrary,
      isEager: () => this._isEager(),
    };
    return this._bucketLeyyo;
  }

  /**
   * The bucket in the storage (an Azure container, a folder of the file system driver); the
   * connection's name when the options have none (the memory bucket).
   * @throws {ConfigLoadError}, {DeveloperError} `leyyo.bucket.invalid-options`.
   */
  get bucketName(): string {
    return this.resolved().name ?? this.name;
  }

  /**
   * The folder inside the bucket the connection works in, without a trailing `/`.
   * @throws {ConfigLoadError}, {DeveloperError} `leyyo.bucket.invalid-options`.
   */
  get prefix(): string | undefined {
    this.resolved();
    return this._bucketPrefix;
  }

  /** The options, as the driver reads them when it opens. */
  protected get options(): O {
    return this.resolved();
  }

  /**
   * The addresses the driver opens with `options`, after its defaults, for the transport policy of
   * `@leyyo/core` (common-1660): checked at attach for options given in code, when the config is
   * read for a config section (at start). None by default: a driver without a network, or one that
   * checks its own connection.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; drivers override it
  protected transportOf(_options: O): readonly BucketTransport[] {
    return [];
  }

  /**
   * The `insecure` option of the connection for an `HttpClient` of `@leyyo/http`, which checks its
   * `baseUrl` again when it is made: spread into its options, empty without an exception.
   */
  protected insecureOption(): { readonly insecure?: TransportInsecure } {
    const { insecure } = this.resolved();
    return insecure?.reason === undefined ? {} : { insecure };
  }

  /**
   * Reports the addresses of `transportOf` to the transport policy of `@leyyo/core`.
   * @throws {DeveloperError} `leyyo.core.transport.refused` off loopback without verified TLS and
   * without an exception, `leyyo.core.transport.no-reason` for one without a reason in `staging` or
   * `production`.
   */
  private _reportTransport(options: O): void {
    const prefix = `BUCKET_${this.tech.replace(/-/g, '_').toUpperCase()}`;
    for (const i of this.transportOf(options)) {
      if (i.address.trim() === '') {
        // A missing address is the driver's own error, at its open.
        continue;
      }
      transportPolicy.check({
        kind: this.tech,
        name: this.name,
        address: i.address,
        tls: i.tls ?? (/^(https|wss):/i.test(i.address) ? 'verified' : 'none'),
        hasCredentials: i.hasCredentials ?? true,
        insecure: options.insecure,
        setting: `the address of the bucket connection (${prefix}_*), or ${prefix}_INSECURE_REASON`,
      });
    }
  }

  /**
   * The options, resolved once and checked: those given in code, or the values of the config, read
   * after the config is loaded. Drivers read them when they open, never in their constructor.
   * @throws {ConfigLoadError}, {DeveloperError} `leyyo.core.config.wrong-config`,
   * `leyyo.bucket.invalid-options`, `leyyo.bucket.unsupported-scope`,
   * `leyyo.bucket.eager-request`, `leyyo.bucket.create-request`.
   */
  protected resolved(): O {
    if (this._bucketResolved === undefined) {
      const read = sourceSettings.read(this._bucketSettings, { area: 'bucket', name: this.name });
      const options = 'options' in read ? read.options : this.toOptions(read.config);
      this._checkOptions(options);
      if (!('options' in read)) {
        // Options in code were checked at attach; a driver may turn the config's values.
        this._checkScope(options);
        this._reportTransport(options);
      }
      this._bucketPrefix = this._prefixOf(options.prefix);
      this._bucketResolved = options;
    }
    return this._bucketResolved;
  }

  /**
   * The options of a config: the config itself by default, since the config class implements the
   * options interface (`C` = `O`). A driver whose config differs (`dsr.3.5`) turns it here.
   */
  protected toOptions(values: C): O {
    return values as unknown as O;
  }

  /**
   * The attached connection of the root driver a driver built on it shares (`dsr.5.5`): of the same
   * class as `own` (the connection the driver would open), with the same connection parameters
   * (its options, compared after the config is resolved) and the same `.native(...)`, both compared
   * deeply. `undefined` when none matches; the driver then opens `own`. The values never reach a
   * log or an error; the start logs once which connection is shared, by name. `area` is the root
   * driver's area (`legacy`); the shared connection is recorded for the `opened` hook
   * (`sharedWith`).
   * @throws {DeveloperError} `leyyo.bucket.ambiguous-share` when several match.
   */
  protected shareOf<R extends BucketRoot>(
    own: R,
    attached: readonly R[],
    area: string,
  ): R | undefined {
    const wanted = this._parametersOf(own);
    const matches = attached.filter(
      (r) =>
        r !== own &&
        r.constructor === own.constructor &&
        isDeepStrictEqual(r.$leyyo.library, own.$leyyo.library) &&
        isDeepStrictEqual(this._parametersOf(r), wanted),
    );
    if (matches.length > 1) {
      throw new DeveloperError(
        'leyyo.bucket.ambiguous-share',
        'Several connections have the parameters of this bucket connection',
        {
          connection: this.name,
          driver: this.tech,
          connections: matches.map((r) => r.name),
          hint: 'The bucket shares the attached connection with the same parameters; with several of them it cannot tell which one to share.',
          fix: `Keep one connection with these parameters (the others are the same connection twice), or make the "${this.name}" bucket's parameters differ from all but one, e.g. another host or user.`,
        },
      );
    }
    const shared = matches[0];
    this._bucketShared = shared === undefined ? undefined : { area, name: shared.name };
    if (shared !== undefined) {
      log.info('a bucket connection shares a connection', {
        bucket: this.name,
        driver: this.tech,
        connection: shared.name,
      });
    }
    return shared;
  }

  /**
   * The connection parameters of a root connection, as plain data (`dsr.5.5`): its options without
   * `eager`, which says when it opens, not where, and with `connectionScope` `process` taken as the
   * default it is, so a root that names it still matches one that leaves it out (sql-22).
   */
  private _parametersOf(root: BucketRoot): unknown {
    const parameters: Record<string, unknown> = { ...root.$leyyo.options() };
    delete parameters['eager'];
    if (parameters['connectionScope'] === 'process') {
      delete parameters['connectionScope'];
    }
    return plain(parameters);
  }

  /**
   * The client of the driver's library, for what Leyyo does not offer. With `connectionScope`
   * `process` it is one object for the process; with `request` it may be the client of the
   * current request only: read it where it is used, never keep it in a field or across requests
   * (Workers refuse a socket of another request).
   * @throws {DeveloperError} `leyyo.bucket.not-open` before `connect`.
   */
  get native(): N {
    if (this._native === undefined) {
      throw new DeveloperError(
        'leyyo.bucket.not-open',
        'The native client exists once the bucket is open',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The client of the library is created when the bucket opens: at bootstrap for an eager connection or one with shouldCreate, else on its first call; before that there is none.',
          fix: `Await connect() of the "${this.name}" bucket before reading .native, read it after a call, check .isConnected first, or open it at start with .configure({ ..., eager: true }) (BUCKET_EAGER=true).`,
        },
      );
    }
    return this._native;
  }

  /** What the driver does with its storage: the `static direction` of its class. */
  get direction(): ConnectionDirection {
    return (this.constructor as { direction?: ConnectionDirection }).direction ?? 'outbound';
  }

  /**
   * How long the client of the connection lives: `process` (default), one client opened once and
   * shared by every call until shutdown, so `native` is the same object for every call; `request`,
   * one client per request (an edge driver), so `native` belongs to the request that reads it and
   * is never kept beyond it. Read from the options, so after the config is loaded for a config
   * source.
   */
  get connectionScope(): BucketConnectionScope {
    return this._scopeOf(this.resolved());
  }

  /**
   * The connection scopes the driver runs: `process` only; a driver that opens a client per
   * request adds `request`. Asked while the connection is built, so a getter, never a field.
   */
  protected get connectionScopes(): readonly BucketConnectionScope[] {
    return PROCESS_SCOPE;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._native !== undefined;
  }

  /** Whether `signUrl` works; a driver without links says no. */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- BucketFs overrides it with a getter
  get hasLinks(): boolean {
    return true;
  }

  /**
   * Whether a `put` link binds the size of the upload (`contentLengthBytes` of `signUrl`); a
   * driver whose links cannot bind it says no, and `signUrl` refuses the option there.
   */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- BucketAzure overrides it with a getter
  get canBindSize(): boolean {
    return true;
  }

  /**
   * Whether the driver has multipart uploads (`startMultipart`, `putPart`, `completeMultipart`,
   * `abortMultipart`); the base refuses them on a driver without.
   */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- drivers with multipart uploads override it with a getter
  get hasMultipart(): boolean {
    return false;
  }

  /**
   * Whether `put` with `canOverwrite: false` is atomic: of several writers at the same moment
   * exactly one wins. `false` for a storage without conditional writes, whose driver checks the key
   * first; never build a lock or a unique key on such a bucket.
   */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- drivers of storages without conditional writes override it with a getter
  get isPutCreateAtomic(): boolean {
    return true;
  }

  /** Whether `copy` with `canOverwrite: false` is atomic, as `isPutCreateAtomic` of `put`. */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- drivers of storages without conditional copies override it with a getter
  get isCopyCreateAtomic(): boolean {
    return true;
  }

  /** The limits of the parts of a multipart upload; S3's (5 MiB to 5 GiB, 10000 parts) by default. */
  get partLimits(): BucketPartLimits {
    return S3_PART_LIMITS;
  }

  /**
   * Opens the connection and checks that the bucket exists, or creates it with `shouldCreate`:
   * `BucketHost` calls it at bootstrap for an eager connection or one with `shouldCreate`, else its
   * first call does, after the config is loaded. Does nothing when it is open; a second call while
   * one is in flight shares it.
   * @throws {BucketNotFoundError} when the bucket does not exist, and the other error classes,
   * mapped from the library's error.
   * @param signal aborts the open (the deadline of a shared first open,
   * `CONNECTIONS_OPEN_TIMEOUT_MS` of `@leyyo/core`): it fails at once, so the next call opens
   * again, and a client that opens anyway is closed.
   */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this._native !== undefined) {
      return;
    }
    if (this._connecting !== undefined) {
      return this._connecting;
    }
    // A missing or wrong config is the config's error, never one of the storage.
    this.resolved();
    const connecting = this._openConnection(signal);
    this._connecting = connecting;
    try {
      await connecting;
    } finally {
      if (this._connecting === connecting) {
        this._connecting = undefined;
      }
    }
  }

  /** Opens the client and checks the bucket, then reports it; `connect` keeps it in flight. */
  private async _openConnection(signal: AbortSignal | undefined): Promise<void> {
    await this._measure('connect', async () => {
      this._native = await this._openWithin(signal);
    });
    this._bucketOpenedAt = Date.now();
    sourceHookTool.opened(bucketHooks, {
      area: 'bucket',
      tech: this.tech,
      name: this.name,
      driver: this,
      settings: this._bucketSettings,
      options: this.resolved(),
      library: this._bucketLibrary,
      ...(this._bucketShared === undefined ? {} : { sharedWith: this._bucketShared }),
      own: this._bucketHooks,
    });
  }

  /**
   * `_openChecked` until `signal` aborts: then it fails at once with `BucketUnavailableError`, and
   * a client that opens late is closed when it arrives.
   */
  private async _openWithin(signal: AbortSignal | undefined): Promise<N> {
    if (signal === undefined) {
      return this._openChecked();
    }
    const params = { ...this._paramsOf('connect'), reason: 'aborted' };
    if (signal.aborted) {
      throw new BucketUnavailableError(params);
    }
    const aborted = Promise.withResolvers<never>();
    const state = { isAborted: false };
    const onAbort = (): void => {
      state.isAborted = true;
      aborted.reject(new BucketUnavailableError(params));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const opening = this._openChecked();
    try {
      return await Promise.race([opening, aborted.promise]);
    } catch (e) {
      if (state.isAborted) {
        // An open that fails late opened nothing; a client that fails to close is logged.
        void opening.then(
          (late) =>
            Promise.resolve()
              .then(() => this.shut(late))
              .catch((f: unknown) => {
                log.warn('a client that opened after its open was aborted failed to close', f, {
                  bucket: this.name,
                  driver: this.tech,
                });
              }),
          () => undefined,
        );
      }
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Opens the client and checks or creates the bucket; a client whose check fails is closed. */
  private async _openChecked(): Promise<N> {
    let native: N;
    try {
      native = await this.open();
    } catch (e) {
      throw this.mapError(e, 'connect');
    }
    try {
      await (this.options.shouldCreate === true
        ? this.createBucket(native)
        : this.checkBucket(native));
    } catch (e) {
      await this.shut(native).catch(() => undefined);
      throw this.mapError(e, 'connect');
    }
    return native;
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. Does nothing when it is closed. An
   * open still in flight is waited for and its client closed, so none is left behind.
   * @throws {BucketStorageError} and the other error classes, mapped from the library's error.
   */
  async close(): Promise<void> {
    if (this._connecting !== undefined) {
      // Its failure belongs to the caller of `connect`; there is nothing to close then.
      await this._connecting.catch(() => undefined);
    }
    const native = this._native;
    if (native === undefined) {
      return;
    }
    this._native = undefined;
    try {
      await this.shut(native);
    } catch (e) {
      throw this.mapError(e, 'close');
    } finally {
      sourceHookTool.closed(bucketHooks, {
        area: 'bucket',
        tech: this.tech,
        name: this.name,
        openedAt: this._bucketOpenedAt,
        own: this._bucketHooks,
      });
    }
  }

  /**
   * Writes an object; a stream is uploaded in parts where the storage needs it.
   * @throws {BucketInputError} for a wrong key or metadata, {BucketConflictError} when the key
   * exists and `canOverwrite` is `false`, {BucketUnavailableError} when the connection is not
   * open, and the other error classes, mapped from the library's error; the reason of `signal`
   * once it aborts. A stream that fails while it is read is {BucketInputError} with `field: 'body'`
   * and `reason: 'source-failed'`; an error of the platform it fails with (the application's own,
   * no unavailable one) comes out as it is.
   * @throws {DeveloperError} `leyyo.bucket.stream-create-only` for a stream with `canOverwrite: false`.
   */
  put(key: string, body: BucketBody, options: BucketPutOptions = {}): Promise<BucketPutResult> {
    if (body instanceof Readable) {
      // A driver reads the stream only after its own awaits (a check, an open file, a session):
      // an error of the stream before then (a file that does not exist) would have no listener
      // and end the process. The error stays on the stream, and its first read throws it.
      body.on('error', () => undefined);
    }
    return this._measure('put', async () => {
      let source: BodyStream | undefined;
      try {
        source = this._sourceOf(body, key);
        const full = this._keyOf(key, 'put');
        const write = this._writeOf(body, source, options);
        const native = await this._nativeFor('put');
        if (!write.canOverwrite && !this.isPutCreateAtomic) {
          this._warnCheckedCreate('put');
        }
        return {
          key,
          etag: await this._abortable(
            options.signal,
            () => this.writeObject(native, full, write),
            (e) => source?.failure ?? this.mapError(e, 'put', key),
          ),
        };
      } catch (e) {
        // A stream that was not written whole is closed, so its file or socket does not stay open.
        source?.abort();
        throw e;
      }
    });
  }

  /**
   * Reads an object as a stream; an error of the stream is one of the error classes too. The call
   * is measured, and reported to the health of the connection, when the body ends or fails, so a
   * download that breaks halfway counts as a failed `get`; a body the caller stops reading early
   * counts as done.
   * @throws {BucketObjectNotFoundError} when there is no object of the key, {BucketRangeError}
   * when the range starts after its end, and the other error classes.
   */
  async get(key: string, options: BucketGetOptions = {}): Promise<BucketObject> {
    const outcome = this._begin('get');
    try {
      // Without an error the body ended or the caller stopped reading it.
      return await this._open(key, options, (e) => {
        if (e === undefined) {
          outcome.done();
        } else {
          outcome.failed(e);
        }
      });
    } catch (e) {
      outcome.failed(e);
      throw e;
    }
  }

  /**
   * Reads a whole object into memory, at most `maxBytes` (64 MiB by default).
   * @throws {BucketObjectNotFoundError} when there is no object of the key,
   * {BucketObjectTooLargeError} when it is larger than `maxBytes`, {BucketInputError} for a wrong
   * `maxBytes`, and the other error classes.
   */
  read(key: string, options: BucketReadOptions = {}): Promise<Uint8Array> {
    return this._measure('get', async () => {
      const maxBytes = options.maxBytes ?? DEFAULT_READ_BYTES;
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
        throw new BucketInputError({
          ...this._paramsOf('get', key),
          field: 'maxBytes',
          reason: 'out-of-range',
        });
      }
      const object = await this._open(key, {});
      const tooLarge = (): BucketObjectTooLargeError =>
        new BucketObjectTooLargeError({ ...this._paramsOf('get', key), maxBytes });
      if (object.info.size > maxBytes) {
        await object.body.cancel().catch(() => undefined);
        throw tooLarge();
      }
      const reader = object.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      // The size of the info may be stale; the bytes read count. A failed read cancels the body.
      try {
        for (;;) {
          const result = await reader.read();
          if (result.done) {
            break;
          }
          size += result.value.byteLength;
          if (size > maxBytes) {
            throw tooLarge();
          }
          chunks.push(result.value);
        }
      } catch (e) {
        await reader.cancel(e).catch(() => undefined);
        throw e;
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    });
  }

  /**
   * What the storage knows of an object.
   * @throws {BucketObjectNotFoundError} when there is no object of the key, and the other error
   * classes.
   */
  stat(key: string): Promise<BucketObjectInfo> {
    return this._measure('stat', async () => {
      const info = await this._stat(key, 'stat');
      if (info === undefined) {
        throw new BucketObjectNotFoundError(this._paramsOf('stat', key));
      }
      return info;
    });
  }

  /**
   * Whether an object of the key exists.
   * @throws {BucketInputError} for a wrong key, and the other error classes.
   */
  exists(key: string): Promise<boolean> {
    return this._measure('stat', async () => (await this._stat(key, 'exists')) !== undefined);
  }

  /**
   * A page of the objects, in key order.
   * @throws {BucketInputError} for a wrong prefix or cursor, and the other error classes.
   */
  list(options: BucketListOptions = {}): Promise<BucketListResult> {
    return this._measure('list', async () => {
      const request = this._listOf(options);
      const native = await this._nativeFor('list');
      let page: BucketListResult;
      try {
        page = await this.listObjects(native, request);
      } catch (e) {
        throw this.mapError(e, 'list');
      }
      return {
        items: page.items.map((i) => ({ ...i, key: this._shortOf(i.key) })),
        prefixes: page.prefixes.map((p) => this._shortOf(p)),
        ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      };
    });
  }

  /**
   * Copies an object inside the bucket, with its media type and metadata.
   * @throws {BucketObjectNotFoundError} when there is no object of `from`, {BucketConflictError}
   * when `to` exists and `canOverwrite` is `false`, and the other error classes; the reason of
   * `signal` once it aborts.
   */
  copy(from: string, to: string, options: BucketCopyOptions = {}): Promise<BucketPutResult> {
    return this._measure('copy', async () => {
      const source = this._keyOf(from, 'copy');
      const target = this._keyOf(to, 'copy');
      const native = await this._nativeFor('copy');
      const { signal } = options;
      if (options.canOverwrite === false && !this.isCopyCreateAtomic) {
        this._warnCheckedCreate('copy');
      }
      const etag = await this._abortable(
        signal,
        () => this.copyObject(native, source, target, options.canOverwrite ?? true, signal),
        (e) => this.mapError(e, 'copy', from),
      );
      return { key: to, etag };
    });
  }

  /**
   * Deletes an object; a missing one is not an error.
   * @throws {BucketInputError} for a wrong key, and the other error classes.
   */
  delete(key: string): Promise<void> {
    return this.deleteMany([key]);
  }

  /**
   * Deletes objects; missing ones are not an error.
   * @throws {BucketInputError} for a wrong key, and the other error classes.
   */
  deleteMany(keys: readonly string[]): Promise<void> {
    return this._measure('delete', async () => {
      const full = [...new Set(keys.map((k) => this._keyOf(k, 'delete')))];
      if (full.length === 0) {
        return;
      }
      const native = await this._nativeFor('delete');
      try {
        await this.deleteObjects(native, full);
      } catch (e) {
        throw this.mapError(e, 'delete');
      }
    });
  }

  /**
   * A link that lets its holder read (`get`) or write (`put`) one object without credentials,
   * until it expires. The object need not exist when it is signed.
   * @throws {BucketInputError} for a wrong key, time or size (a size on a `get` link included),
   * and the other error classes.
   * @throws {DeveloperError} `leyyo.bucket.no-links` when the driver has no links (`hasLinks`),
   * `leyyo.bucket.no-size-binding` for a size the driver cannot bind (`canBindSize`).
   */
  signUrl(key: string, options: BucketSignOptions = {}): Promise<string> {
    return this._measure('sign', async () => {
      const full = this._keyOf(key, 'sign');
      const expiresInSeconds =
        options.expiresInSeconds ?? this.options.linkTtlSeconds ?? DEFAULT_LINK_SECONDS;
      if (!this._isLinkTime(expiresInSeconds)) {
        throw new BucketInputError({
          ...this._paramsOf('sign', key),
          field: 'expiresInSeconds',
          reason: 'out-of-range',
        });
      }
      if (!this.hasLinks) {
        throw new DeveloperError('leyyo.bucket.no-links', 'This bucket cannot sign links', {
          connection: this.name,
          driver: this.tech,
          hint: `The ${this.tech} driver has no signed links (or they are not set up), so signUrl has nothing to sign with.`,
          fix: `Check bucket.hasLinks before calling signUrl and serve the object through the application otherwise (bucket.get(...)); for the file system driver set link.baseUrl and link.secret (BUCKET_FS_LINK_BASE_URL, BUCKET_FS_LINK_SECRET).`,
        });
      }
      const method = options.method ?? 'get';
      const size = options.contentLengthBytes;
      if (size !== undefined) {
        this._checkLinkSize(key, method, size);
      }
      const native = await this._nativeFor('sign');
      // A put link always binds the media type and a get link always says how to answer, so the
      // holder of a link never makes a browser render what it uploaded.
      const request: BucketLinkRequest =
        method === 'put'
          ? {
              method,
              expiresInSeconds,
              contentType: options.contentType ?? DEFAULT_TYPE,
              ...(size === undefined ? {} : { contentLengthBytes: size }),
            }
          : {
              method,
              expiresInSeconds,
              contentDisposition: options.contentDisposition ?? DEFAULT_DISPOSITION,
            };
      try {
        return await this.signLink(native, full, request);
      } catch (e) {
        throw this.mapError(e, 'sign', key);
      }
    });
  }

  /**
   * Begins a multipart upload of an object: its parts are written one by one (`putPart`, from any
   * process, in any order) and the object appears only when `completeMultipart` puts them
   * together. An upload never completed holds its parts until `abortMultipart`, or until the
   * storage removes them (a lifecycle rule of the bucket).
   * @throws {BucketInputError} for a wrong key or metadata, and the other error classes.
   * @throws {DeveloperError} `leyyo.bucket.no-multipart` when the driver has none (`hasMultipart`).
   */
  startMultipart(key: string, options: BucketMultipartOptions = {}): Promise<BucketMultipart> {
    return this._measure('multipart', async () => {
      if (!this.hasMultipart || this.startParts === undefined) {
        throw this._noMultipart();
      }
      const full = this._keyOf(key, 'multipart');
      const metadata = options.metadata ?? {};
      this._checkMetadata(metadata);
      const start: BucketMultipartStart = {
        contentType: options.contentType ?? DEFAULT_TYPE,
        ...(options.contentDisposition === undefined
          ? {}
          : { contentDisposition: options.contentDisposition }),
        ...(options.cacheControl === undefined ? {} : { cacheControl: options.cacheControl }),
        metadata,
      };
      const native = await this._nativeFor('multipart');
      const startParts = this.startParts.bind(this);
      return {
        key,
        uploadId: await this._abortable(
          options.signal,
          () => startParts(native, full, start),
          (e) => this.mapError(e, 'multipart', key),
        ),
      };
    });
  }

  /**
   * Writes a part of a multipart upload; writing a number again replaces its part.
   *
   * The driver does not read `bytes` after the call settles: it has sent them, copied them or cut
   * its request by then. So a caller may fill the same buffer again for its next part; until the
   * call settles the bytes must stay as they are.
   * @throws {BucketInputError} for a wrong upload, part number (1 to `partLimits.maxParts`) or
   * bytes (1 to `partLimits.maxPartBytes`), {BucketObjectNotFoundError} when the upload is gone
   * (completed or aborted), and the other error classes; the reason of `signal` once it aborts
   * (`BucketCallOptions`).
   * @throws {DeveloperError} `leyyo.bucket.no-multipart` when the driver has none.
   */
  putPart(
    upload: BucketMultipart,
    partNumber: number,
    bytes: Uint8Array,
    options: BucketCallOptions = {},
  ): Promise<BucketPart> {
    return this._measure('multipart', async () => {
      if (!this.hasMultipart || this.writePart === undefined) {
        throw this._noMultipart();
      }
      const full = this._multipartKeyOf(upload);
      const limits = this.partLimits;
      if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > limits.maxParts) {
        throw this._partError(upload.key, 'partNumber', 'out-of-range');
      }
      if (!(bytes instanceof Uint8Array)) {
        throw this._partError(upload.key, 'bytes', 'wrong-type');
      }
      if (bytes.byteLength === 0 || bytes.byteLength > limits.maxPartBytes) {
        throw this._partError(upload.key, 'bytes', 'out-of-range');
      }
      const native = await this._nativeFor('multipart');
      const writePart = this.writePart.bind(this);
      const { signal } = options;
      const etag = await this._abortable(
        signal,
        () => writePart(native, full, upload.uploadId, partNumber, bytes, signal),
        (e) => this.mapError(e, 'multipart', upload.key),
      );
      return { partNumber, etag, sizeBytes: bytes.byteLength };
    });
  }

  /**
   * Puts the parts of a multipart upload together into its object, in the order of their numbers;
   * the upload is gone after it.
   * @throws {BucketInputError} for no parts, numbers not in rising order, or a part smaller than
   * `partLimits.minPartBytes` that is not the last; {BucketObjectNotFoundError} when the upload is
   * gone, and the other error classes; the reason of `signal` once it aborts (`BucketCallOptions`).
   * @throws {DeveloperError} `leyyo.bucket.no-multipart` when the driver has none.
   */
  completeMultipart(
    upload: BucketMultipart,
    parts: readonly BucketPart[],
    options: BucketCallOptions = {},
  ): Promise<BucketPutResult> {
    return this._measure('multipart', async () => {
      if (!this.hasMultipart || this.completeParts === undefined) {
        throw this._noMultipart();
      }
      const full = this._multipartKeyOf(upload);
      this._checkParts(upload.key, parts);
      const native = await this._nativeFor('multipart');
      const completeParts = this.completeParts.bind(this);
      const { signal } = options;
      return {
        key: upload.key,
        etag: await this._abortable(
          signal,
          () => completeParts(native, full, upload.uploadId, parts, signal),
          (e) => this.mapError(e, 'multipart', upload.key),
        ),
      };
    });
  }

  /**
   * Gives up a multipart upload and removes its parts; an upload that is gone is not an error.
   * @throws {BucketInputError} for a wrong upload, and the other error classes.
   * @throws {DeveloperError} `leyyo.bucket.no-multipart` when the driver has none.
   */
  abortMultipart(upload: BucketMultipart): Promise<void> {
    return this._measure('multipart', async () => {
      if (!this.hasMultipart || this.abortParts === undefined) {
        throw this._noMultipart();
      }
      const full = this._multipartKeyOf(upload);
      const native = await this._nativeFor('multipart');
      try {
        await this.abortParts(native, full, upload.uploadId);
      } catch (e) {
        throw this.mapError(e, 'multipart', upload.key);
      }
    });
  }

  /**
   * The health check of the bucket: checks that it exists, measured as `ping`.
   * @throws {BucketUnavailableError} when the connection is not open, and the other error classes.
   */
  async ping(): Promise<void> {
    await this._measure('ping', async () => {
      const native = await this._nativeFor('ping');
      try {
        await this.checkBucket(native);
      } catch (e) {
        throw this.mapError(e, 'ping');
      }
    });
  }

  /**
   * Turns an error of the library into an error class of the package, the original as its cause;
   * for errors of the native client. An error of the platform comes back as it is.
   */
  mapError(e: unknown, op = 'native', key?: string): BaseError {
    if (e instanceof BucketReportedError) {
      return e.kind.from(e, this._paramsOf(op, key));
    }
    if (e instanceof BaseError) {
      return e;
    }
    const cls = this.errorClassOf(e) ?? BucketStorageError;
    return cls.from(e, this._paramsOf(op, key));
  }

  /**
   * An error of the package for the connection, the operation and the key, for drivers that
   * report a failure themselves.
   */
  protected failure(cls: BucketErrorClass, op: string, key?: string): BaseError {
    return new cls(this._paramsOf(op, this._shortOrUndefined(key)));
  }

  /**
   * The failure of a completion whose parts the storage does not have (a part number never
   * written, or an entity tag of another write), for a driver that checks them itself: a
   * `BucketInputError` with `field: 'parts'` and `reason: 'unknown-part'`, of the full key.
   */
  protected partFailure(key: string): BaseError {
    return new BucketInputError({
      ...this._paramsOf('multipart', this._shortOrUndefined(key)),
      field: 'parts',
      reason: 'unknown-part',
    });
  }

  /** A `BucketInputError` of the full key, for a driver whose storage cannot hold that key. */
  protected keyFailure(op: string, key: string, reason: string): BaseError {
    return new BucketInputError({
      ...this._paramsOf(op, this._shortOrUndefined(key)),
      field: 'key',
      reason,
    });
  }

  /** A field of a library error (`code`, `name`, `statusCode`, ...); `undefined` without it. */
  protected fieldOf(e: unknown, field: string): unknown {
    return typeof e === 'object' && e !== null && field in e
      ? (e as Record<string, unknown>)[field]
      : undefined;
  }

  /**
   * Whether `code` is an error code of a Node.js socket that could not connect or broke: one of
   * `networkErrors.codes` of `@leyyo/core`, the one table of leyyo.
   */
  protected isNetworkCode(code: unknown): boolean {
    return typeof code === 'string' && networkErrors.codes.has(code);
  }

  /**
   * Warns once for each of `keys` that `.native(...)` sets too: the options win over it
   * (`dsr.4.3`).
   */
  protected warnOverridden(library: object, keys: readonly string[]): void {
    for (const key of keys) {
      if ((library as Record<string, unknown>)[key] !== undefined) {
        log.warn('an option of .native(...) is overridden by the options', {
          option: key,
          bucket: this.name,
          driver: this.tech,
        });
      }
    }
  }

  /**
   * The time limit of one request: `requestTimeoutMs` of the options, `fallback` without it (5
   * minutes by default); `0` is none.
   */
  protected requestTimeoutOf(fallback = DEFAULT_REQUEST_MS): number {
    return this.resolved().requestTimeoutMs ?? fallback;
  }

  /**
   * The body of a download that fails with `BucketTimeoutError` when the storage sends nothing for
   * `ms` while it is read; a slow reader never trips it, so a large download is never cut. `0`
   * gives the body as it is. A Node.js stream of a library goes in as `Readable.toWeb(stream)`.
   */
  protected idleRead(source: ReadableStream<Uint8Array>, ms: number): ReadableStream<Uint8Array> {
    if (ms <= 0) {
      return source;
    }
    const guard: IdleGuard = new IdleGuard(source, {
      ms,
      mode: 'read',
      onIdle: () => {
        guard.fail(this._idleError(ms, 'download'));
      },
      errorOf: (e) => this._streamError(e),
    });
    return guard.readable;
  }

  /**
   * Runs an upload of `body` (`write` gets the stream to upload) and fails it with
   * `BucketTimeoutError` when the storage takes no bytes for `ms`, or does not answer within `ms`
   * of the last byte; a slow source never trips it, so a large upload is never cut. `0` runs the
   * upload without a limit. A library that needs a Node.js stream gets `Readable.fromWeb(body)`.
   */
  protected async idleWrite<T>(
    body: ReadableStream<Uint8Array>,
    ms: number,
    write: (body: ReadableStream<Uint8Array>) => Promise<T>,
  ): Promise<T> {
    if (ms <= 0) {
      return write(body);
    }
    let onIdle: (e: Error) => void = () => undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      onIdle = reject;
    });
    const guard: IdleGuard = new IdleGuard(body, {
      ms,
      mode: 'write',
      onIdle: () => {
        const e = this._idleError(ms, 'upload');
        onIdle(e);
        // Still uploading, the error stops the driver's read of the body and cancels the body.
        guard.fail(e);
      },
      errorOf: (e) => this._streamError(e),
    });
    const work = write(guard.readable);
    // The work of a stalled storage may settle later; its error then has nobody to go to.
    work.catch(() => undefined);
    try {
      return await Promise.race([work, expired]);
    } finally {
      guard.stop();
    }
  }

  /** An entity tag without its quotes, as the package gives it. */
  protected etagOf(etag: string | undefined): string {
    return (etag ?? '').replaceAll('"', '');
  }

  /** Creates the client of the library. */
  protected abstract open(): Promise<N>;
  /** Closes the client of the library. */
  protected abstract shut(native: N): Promise<void>;
  /** Checks that the bucket exists; an error the driver maps to `BucketNotFoundError` when not. */
  protected abstract checkBucket(native: N): Promise<void>;
  /** Creates the bucket when it does not exist. */
  protected abstract createBucket(native: N): Promise<void>;
  /** Writes an object of the full key and gives its entity tag. */
  protected abstract writeObject(native: N, key: string, write: BucketWrite): Promise<string>;
  /** Opens an object of the full key; its info carries the full key. */
  protected abstract readObject(native: N, key: string, range?: BucketRange): Promise<BucketRead>;
  /** What the storage knows of an object of the full key, or `undefined` when there is none. */
  protected abstract statObject(native: N, key: string): Promise<BucketObjectInfo | undefined>;
  /** A page of objects; keys and prefixes are full. */
  protected abstract listObjects(native: N, request: BucketListRequest): Promise<BucketListResult>;
  /**
   * Copies an object between full keys and gives the entity tag of the copy; `signal` is the
   * caller's, for the library's call where it takes one.
   */
  protected abstract copyObject(
    native: N,
    from: string,
    to: string,
    canOverwrite: boolean,
    signal?: AbortSignal,
  ): Promise<string>;
  /** Deletes objects of full keys; missing ones are not an error. */
  protected abstract deleteObjects(native: N, keys: readonly string[]): Promise<void>;
  /** Signs a link to an object of the full key. */
  protected abstract signLink(native: N, key: string, request: BucketLinkRequest): Promise<string>;
  /** The error class of a library error; `undefined` for `BucketStorageError`. */
  protected abstract errorClassOf(e: unknown): BucketErrorClass | undefined;

  /**
   * Begins a multipart upload of the full key and gives its id; a driver with `hasMultipart`
   * has it and the other part methods.
   */
  protected startParts?(native: N, key: string, start: BucketMultipartStart): Promise<string>;
  /**
   * Writes a part of an upload and gives its entity tag; `signal` is the caller's, for the
   * library's call where it takes one.
   */
  protected writePart?(
    native: N,
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<string>;
  /**
   * Puts the parts (checked, in rising order) together and gives the entity tag of the object;
   * `signal` as in `writePart`.
   */
  protected completeParts?(
    native: N,
    key: string,
    uploadId: string,
    parts: readonly BucketPart[],
    signal?: AbortSignal,
  ): Promise<string>;
  /** Removes an upload and its parts; one that is gone is not an error. */
  protected abortParts?(native: N, key: string, uploadId: string): Promise<void>;

  /**
   * Runs a call of the driver that the caller may stop: an aborted signal rejects it with its
   * reason before the call and at once while it runs (the driver's call, given the signal, is cut
   * by its library; a late outcome has nobody to go to). Any other error goes through `mapped`.
   */
  private async _abortable<T>(
    signal: AbortSignal | undefined,
    call: () => Promise<T>,
    mapped: (e: unknown) => unknown,
  ): Promise<T> {
    if (signal === undefined) {
      try {
        return await call();
      } catch (e) {
        throw mapped(e);
      }
    }
    signal.throwIfAborted();
    let onAbort: () => void = () => undefined;
    // Settles (with nothing) once the signal aborts; the reason is thrown by the signal itself.
    const aborted = new Promise<undefined>((resolve) => {
      onAbort = (): void => {
        resolve(undefined);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const work = call();
    // An aborted call may still settle; its outcome then has nobody to go to.
    work.catch(() => undefined);
    try {
      const outcome = await Promise.race([work.then((value) => ({ value })), aborted]);
      signal.throwIfAborted();
      // Not aborted: the work won the race.
      return (outcome as { value: T }).value;
    } catch (e) {
      // The library's own abort error of a call the caller stopped: the caller's reason instead.
      signal.throwIfAborted();
      throw mapped(e);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** The error of a multipart call on a driver without them. */
  private _noMultipart(): DeveloperError {
    return new DeveloperError('leyyo.bucket.no-multipart', 'This bucket has no multipart uploads', {
      connection: this.name,
      driver: this.tech,
      hint: `The ${this.tech} driver cannot write an object in parts, so startMultipart, putPart, completeMultipart and abortMultipart have nothing to call.`,
      fix: 'Check bucket.hasMultipart before a multipart upload and write the object with bucket.put(key, stream) otherwise.',
    });
  }

  /**
   * The full key of an upload, its id checked.
   * @throws {BucketInputError} for a wrong key or an empty id.
   */
  private _multipartKeyOf(upload: BucketMultipart): string {
    const full = this._keyOf(upload.key, 'multipart');
    if (typeof upload.uploadId !== 'string' || upload.uploadId === '') {
      throw this._partError(upload.key, 'uploadId', 'empty');
    }
    return full;
  }

  /**
   * Checks the parts of a completion: at least one, numbers in rising order, each but the last at
   * least `partLimits.minPartBytes`.
   * @throws {BucketInputError} with `field: 'parts'`.
   */
  private _checkParts(key: string, parts: readonly BucketPart[]): void {
    if (parts.length === 0) {
      throw this._partError(key, 'parts', 'empty');
    }
    const { minPartBytes, maxParts } = this.partLimits;
    let last = 0;
    for (const part of parts) {
      const number = part.partNumber;
      if (!Number.isSafeInteger(number) || number <= last || number > maxParts) {
        throw this._partError(key, 'parts', 'not-in-order');
      }
      if (typeof part.etag !== 'string' || part.etag === '') {
        throw this._partError(key, 'parts', 'empty-etag');
      }
      last = number;
    }
    if (parts.slice(0, -1).some((p) => p.sizeBytes < minPartBytes)) {
      throw this._partError(key, 'parts', 'too-small');
    }
  }

  /** A `BucketInputError` of a multipart call. */
  private _partError(key: string, field: string, reason: string): BucketInputError {
    return new BucketInputError({ ...this._paramsOf('multipart', key), field, reason });
  }

  /**
   * Opens an object: the work of `get` and `read`. `onSettle` hears once when the body is done:
   * without an argument when it ended or its reader stopped, with the error when it failed.
   */
  private async _open(
    key: string,
    options: BucketGetOptions,
    onSettle?: (e?: unknown) => void,
  ): Promise<BucketObject> {
    const full = this._keyOf(key, 'get');
    const range = options.range;
    if (range !== undefined && !this._isRange(range)) {
      throw new BucketInputError({
        ...this._paramsOf('get', key),
        field: 'range',
        reason: 'wrong',
      });
    }
    const native = await this._nativeFor('get');
    let object: BucketRead;
    try {
      object = await this.readObject(native, full, range);
    } catch (e) {
      throw this.mapError(e, 'get', key);
    }
    const sizeBytes = object.isDecoded === true ? 0 : this._sizeOf(object.info.size, range);
    const body = this._bodyOf(object.body, key, sizeBytes, onSettle);
    let node: Readable | undefined;
    return {
      info: { ...object.info, key },
      body,
      nodeStream: () => {
        node ??= Readable.fromWeb(body);
        return node;
      },
    };
  }

  /** What the storage knows of an object, or `undefined`: the work of `stat` and `exists`. */
  private async _stat(key: string, op: string): Promise<BucketObjectInfo | undefined> {
    const full = this._keyOf(key, op);
    const native = await this._nativeFor(op);
    let info: BucketObjectInfo | undefined;
    try {
      info = await this.statObject(native, full);
    } catch (e) {
      throw this.mapError(e, op, key);
    }
    return info === undefined ? undefined : { ...info, key };
  }

  /**
   * The stream of a body whose errors are the error classes of the package. A body whose reader
   * takes no bytes for `downloadIdleTimeoutMs` while bytes wait for it fails with
   * `BucketTimeoutError`, which destroys the source and gives back what holds it open. A body that
   * ends before its `sizeBytes` fails with `BucketStorageError`: a storage that drops an object
   * while it is read (an overwrite, a delete) may end the stream as if it were whole.
   */
  private _bodyOf(
    source: ReadableStream<Uint8Array>,
    key: string,
    sizeBytes: number,
    onSettle?: (e?: unknown) => void,
  ): ReadableStream<Uint8Array> {
    const ms = this.resolved().downloadIdleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_MS;
    return new UnreadGuard(source, {
      ms,
      unreadError: () => this._unreadError(ms, key),
      errorOf: (e) => this.mapError(e, 'get', key),
      sizeBytes,
      cutError: (received) => this._cutError(received, sizeBytes, key),
      ...(onSettle === undefined ? {} : { onSettle }),
    }).readable;
  }

  /** The bytes of an object of `size` a range gives. */
  private _sizeOf(size: number, range: BucketRange | undefined): number {
    return range === undefined ? size : Math.min(size, (range.end ?? size - 1) + 1) - range.start;
  }

  /** The failure of a download that ended before its last byte. */
  private _cutError(receivedBytes: number, sizeBytes: number, key: string): BucketStorageError {
    return new BucketStorageError({
      ...this._paramsOf('get', key),
      reason: 'cut-short',
      receivedBytes,
      sizeBytes,
    });
  }

  /** The failure of a download its reader left unread. */
  private _unreadError(ms: number, key: string): BaseError {
    return this.mapError(
      new BucketReportedError(
        BucketTimeoutError,
        `The download was not read for more than ${String(ms)} ms`,
      ),
      'get',
      key,
    );
  }

  /** An error of a stream as it is, for `mapError` later; a thrown value that is no error, wrapped. */
  private _streamError(e: unknown): Error {
    return e instanceof Error ? e : new BucketReportedError(BucketStorageError, String(e));
  }

  /** The failure of a stalled transfer. */
  private _idleError(ms: number, what: string): BucketReportedError {
    return new BucketReportedError(
      BucketTimeoutError,
      `The ${what} stalled for more than ${String(ms)} ms`,
    );
  }

  /**
   * The native client: a connection left for its first call opens here (concurrent first calls
   * share one open, `ensureOpen` of `@leyyo/core`); `BucketUnavailableError` when it is not open
   * (closed, or never registered with a host).
   */
  private async _nativeFor(op: string): Promise<N> {
    if (this._native === undefined) {
      await connections.find('bucket', this.name)?.ensureOpen();
    }
    if (this._native === undefined) {
      throw new BucketUnavailableError(this._paramsOf(op));
    }
    return this._native;
  }

  /**
   * Whether the connection opens at start: never with the request scope, else `shouldCreate` (the
   * bucket is created at bootstrap), else `BUCKET_EAGER`, else its own `eager`, else the driver's
   * `defaultEager`.
   * @throws {DeveloperError} `leyyo.bucket.eager-request` for `BUCKET_EAGER=true` with the request
   * scope.
   */
  private _isEager(): boolean {
    const options = this.resolved();
    const area = config.isLoaded ? config.get(BucketConfig).eager : undefined;
    // The request scope first: `BUCKET_EAGER=true` is refused there also with `shouldCreate`, which
    // `_checkScope` refuses with that scope anyway.
    if (this._isPerRequest(area)) {
      return false;
    }
    if (options.shouldCreate === true) {
      return true;
    }
    return (
      area ??
      options.eager ??
      (this.constructor as { defaultEager?: boolean }).defaultEager === true
    );
  }

  /**
   * The stream of a stream body of `put`, whose own failure is never read as one of the storage; `undefined` for text and bytes.
   * @throws {BucketInputError} for a body that is none of them.
   */
  private _sourceOf(body: BucketBody, key: string): BodyStream | undefined {
    if (typeof body === 'string' || body instanceof Uint8Array) {
      return undefined;
    }
    const wrong = (): BucketInputError =>
      new BucketInputError({ ...this._paramsOf('put'), field: 'body', reason: 'wrong-type' });
    if (!BodyStream.isSource(body)) {
      throw wrong();
    }
    return new BodyStream(body, wrong, (e) =>
      e instanceof BaseError && !(e instanceof ServiceUnavailableError)
        ? e
        : BucketInputError.from(e, {
            ...this._paramsOf('put', key),
            field: 'body',
            reason: 'source-failed',
          }),
    );
  }

  /** The write of `put`: text as bytes, a stream as its web stream, the defaults, the metadata checked. */
  private _writeOf(
    body: BucketBody,
    source: BodyStream | undefined,
    options: BucketPutOptions,
  ): BucketWrite {
    const text = typeof body === 'string' ? new TextEncoder().encode(body) : undefined;
    const bytes = source?.stream ?? text ?? (body instanceof Uint8Array ? body : undefined);
    if (bytes === undefined) {
      throw new BucketInputError({ ...this._paramsOf('put'), field: 'body', reason: 'wrong-type' });
    }
    const canOverwrite = options.canOverwrite ?? true;
    if (!canOverwrite && source !== undefined) {
      throw new DeveloperError(
        'leyyo.bucket.stream-create-only',
        'canOverwrite: false needs a text or bytes body, not a stream',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A create-only write may have to be checked or retried as a whole; a stream can be read only once.',
          fix: 'Read the stream into bytes first and put them with { canOverwrite: false }, or leave canOverwrite out (true) to write the stream.',
        },
      );
    }
    const metadata = options.metadata ?? {};
    this._checkMetadata(metadata);
    return {
      body: bytes,
      contentType: options.contentType ?? DEFAULT_TYPE,
      ...(options.contentDisposition === undefined
        ? {}
        : { contentDisposition: options.contentDisposition }),
      ...(options.cacheControl === undefined ? {} : { cacheControl: options.cacheControl }),
      metadata: { ...metadata },
      canOverwrite,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
  }

  /** The request of `list`: the full prefix and the corrected limit. */
  private _listOf(options: BucketListOptions): BucketListRequest {
    const prefix = options.prefix ?? '';
    if (prefix.startsWith('/') || CONTROL.test(prefix) || prefix.includes('\\')) {
      throw new BucketInputError({ ...this._paramsOf('list'), field: 'prefix', reason: 'wrong' });
    }
    // A prefix is the start of a key: its last segment may be partial, but no segment is `.` or
    // `..`, which a file system driver would walk out of the bucket with.
    if (prefix.split('/').some((s) => s === '.' || s === '..')) {
      throw new BucketInputError({
        ...this._paramsOf('list'),
        field: 'prefix',
        reason: 'dot-segment',
      });
    }
    if (options.delimiter === '') {
      throw new BucketInputError({
        ...this._paramsOf('list'),
        field: 'delimiter',
        reason: 'empty',
      });
    }
    const limit = Math.min(MAX_LIST, Math.max(1, Math.trunc(options.limit ?? MAX_LIST)));
    return {
      prefix: this.prefix === undefined ? prefix : `${this.prefix}/${prefix}`,
      ...(options.delimiter === undefined ? {} : { delimiter: options.delimiter }),
      limit: Number.isFinite(limit) ? limit : MAX_LIST,
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    };
  }

  /**
   * The full key of a key: checked, with the prefix of the connection.
   * @throws {BucketInputError} with `field: 'key'` and the reason.
   */
  private _keyOf(key: string, op: string): string {
    const reason = this._keyProblemOf(key);
    if (reason !== undefined) {
      throw new BucketInputError({ ...this._paramsOf(op, key), field: 'key', reason });
    }
    const full = this.prefix === undefined ? key : `${this.prefix}/${key}`;
    if (Buffer.byteLength(full) > MAX_KEY_BYTES) {
      throw new BucketInputError({ ...this._paramsOf(op, key), field: 'key', reason: 'too-long' });
    }
    return full;
  }

  /** What is wrong with a key, or `undefined`. */
  private _keyProblemOf(key: unknown): string | undefined {
    if (typeof key !== 'string' || key === '') {
      return 'empty';
    }
    if (CONTROL.test(key)) {
      return 'control-character';
    }
    if (key.includes('\\')) {
      return 'backslash';
    }
    if (key.startsWith('/') || key.endsWith('/')) {
      return 'slash-at-end';
    }
    for (const segment of key.split('/')) {
      if (segment === '') {
        return 'empty-segment';
      }
      if (segment === '.' || segment === '..') {
        return 'dot-segment';
      }
    }
    return undefined;
  }

  /**
   * Checks the user metadata.
   * @throws {BucketInputError} with `field: 'metadata'`.
   */
  private _checkMetadata(metadata: BucketMetadata): void {
    let size = 0;
    for (const [name, value] of Object.entries(metadata)) {
      if (!METADATA_NAME.test(name) || typeof value !== 'string' || !PRINTABLE.test(value)) {
        throw new BucketInputError({
          ...this._paramsOf('put'),
          field: 'metadata',
          reason: 'wrong-entry',
          entry: name,
        });
      }
      size += name.length + value.length;
    }
    if (size > MAX_METADATA_BYTES) {
      throw new BucketInputError({
        ...this._paramsOf('put'),
        field: 'metadata',
        reason: 'too-long',
      });
    }
  }

  /** The key without the prefix of the connection. */
  private _shortOf(full: string): string {
    return this.prefix === undefined ? full : full.slice(this.prefix.length + 1);
  }

  /** The key without the prefix, when it has the prefix. */
  private _shortOrUndefined(full: string | undefined): string | undefined {
    if (full === undefined || this.prefix === undefined) {
      return full;
    }
    return full.startsWith(`${this.prefix}/`) ? this._shortOf(full) : full;
  }

  /** The params of an error: the connection, the operation and the key. */
  private _paramsOf(op: string, key?: string): ErrorParams {
    return { connection: this.name, driver: this.tech, op, ...(key === undefined ? {} : { key }) };
  }

  /** Whether a range is whole numbers in order. */
  private _isRange(range: BucketRange): boolean {
    const { start, end } = range;
    return (
      Number.isSafeInteger(start) &&
      start >= 0 &&
      (end === undefined || (Number.isSafeInteger(end) && end >= start))
    );
  }

  /** Whether a link time is a whole number of seconds a storage accepts. */
  /**
   * Checks the size of a link: a whole number from 0, on a `put` link, of a driver that binds it.
   * @throws {BucketInputError} with `field: 'contentLengthBytes'`.
   * @throws {DeveloperError} `leyyo.bucket.no-size-binding` without `canBindSize`.
   */
  private _checkLinkSize(key: string, method: BucketLinkMethod, size: number): void {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new BucketInputError({
        ...this._paramsOf('sign', key),
        field: 'contentLengthBytes',
        reason: 'out-of-range',
      });
    }
    if (method !== 'put') {
      throw new BucketInputError({
        ...this._paramsOf('sign', key),
        field: 'contentLengthBytes',
        reason: 'put-only',
      });
    }
    if (!this.canBindSize) {
      throw new DeveloperError(
        'leyyo.bucket.no-size-binding',
        'This bucket cannot bind the size of a link',
        {
          connection: this.name,
          driver: this.tech,
          hint: `A put link of the ${this.tech} driver cannot bind the size of the upload, so its holder could write more than it declared.`,
          fix: 'Check bucket.canBindSize before giving contentLengthBytes; without it, take the upload through the application (bucket.put(...) with a size check) or check the size of the object after the upload (bucket.stat(...)) and delete it when it is wrong.',
        },
      );
    }
  }

  private _isLinkTime(seconds: number): boolean {
    return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= MAX_LINK_SECONDS;
  }

  /**
   * The prefix of the connection without a trailing `/`.
   * @throws {DeveloperError} `leyyo.bucket.invalid-options`.
   */
  private _prefixOf(prefix: string | undefined): string | undefined {
    if (prefix === undefined) {
      return undefined;
    }
    const trimmed = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    if (this._keyProblemOf(trimmed) !== undefined) {
      throw new DeveloperError('leyyo.bucket.invalid-options', 'The prefix of a bucket is a key', {
        connection: this.name,
        driver: this.tech,
        option: 'prefix',
        hint: 'The prefix is put in front of every key, so it follows the rules of a key itself.',
        fix: "Give a prefix that is a valid key, with or without a trailing /: .configure({ ..., prefix: 'users/avatars' }) or the _PREFIX key of the driver's config (BUCKET_S3_PREFIX); leave it out for none.",
      });
    }
    return trimmed;
  }

  /**
   * Checks the options every driver shares.
   * @throws {DeveloperError} `leyyo.bucket.invalid-options`.
   */
  private _checkOptions(options: O): void {
    const { name, linkTtlSeconds, requestTimeoutMs, downloadIdleTimeoutMs } = options;
    const wrong =
      name !== undefined && (typeof name !== 'string' || name === '')
        ? 'name'
        : linkTtlSeconds !== undefined && !this._isLinkTime(linkTtlSeconds)
          ? 'linkTtlSeconds'
          : requestTimeoutMs !== undefined && !this._isTimerTime(requestTimeoutMs)
            ? 'requestTimeoutMs'
            : downloadIdleTimeoutMs !== undefined && !this._isTimerTime(downloadIdleTimeoutMs)
              ? 'downloadIdleTimeoutMs'
              : undefined;
    if (wrong !== undefined) {
      throw new DeveloperError('leyyo.bucket.invalid-options', 'An option of the bucket is wrong', {
        connection: this.name,
        driver: this.tech,
        option: wrong,
        hint: 'name is the bucket of the storage, linkTtlSeconds the lifetime of a signed link, requestTimeoutMs the limit of a call and downloadIdleTimeoutMs how long a download may go unread (0 for none); each has a range the drivers rely on, and a timer longer than 2147483647 ms would fire at once.',
        fix: `Correct ${wrong} of the "${this.name}" bucket: name a non-empty text, linkTtlSeconds a whole number of seconds from 1 to 604800 (7 days; 3600 by default), requestTimeoutMs and downloadIdleTimeoutMs whole numbers of milliseconds from 0 (no limit) to 2147483647; or leave the optional ones out.`,
      });
    }
  }

  /**
   * Refuses a `connectionScope` the driver does not run, and `eager: true` or `shouldCreate: true`
   * with the request scope.
   * @throws {DeveloperError} `leyyo.bucket.unsupported-scope`, `leyyo.bucket.eager-request`,
   * `leyyo.bucket.create-request`.
   */
  private _checkScope(options: O): void {
    const scope = this._scopeOf(options);
    if (this.connectionScopes.includes(scope)) {
      if (scope === 'request' && (options as { readonly eager?: boolean }).eager === true) {
        this._refuseEagerRequest('eager: true');
      }
      if (scope === 'request' && options.shouldCreate === true) {
        this._refuseCreateRequest();
      }
      return;
    }
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.bucket.unsupported-scope',
      `${driver} (${this.name}) does not run with the connection scope ${scope}`,
      {
        connection: this.name,
        driver: this.tech,
        scope,
        scopes: [...this.connectionScopes],
        hint: 'A client per request is for runtimes that forbid reusing a socket across requests (Cloudflare Workers); the drivers of Node.js open one client for the process.',
        fix: `Leave connectionScope out of the options of ${driver} (process), or use a driver that runs per request.`,
      },
    );
  }

  /** The `connectionScope` of the options; `process` without it. */
  private _scopeOf(options: O): BucketConnectionScope {
    return options.connectionScope ?? 'process';
  }

  /**
   * Whether the connection has the request scope, so nothing opens it at start: its client opens
   * per request.
   * @throws {DeveloperError} `leyyo.bucket.eager-request` when `BUCKET_EAGER` (`area`) turns it on.
   */
  private _isPerRequest(area: boolean | undefined): boolean {
    if (this._scopeOf(this.resolved()) !== 'request') {
      return false;
    }
    if (area === true) {
      this._refuseEagerRequest('BUCKET_EAGER=true');
    }
    return true;
  }

  /**
   * Refuses to open a connection with the request scope at start.
   * @throws {DeveloperError} `leyyo.bucket.eager-request`.
   */
  private _refuseEagerRequest(given: string): never {
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.bucket.eager-request',
      `${driver} (${this.name}) opens a client per request and cannot open at start (${given})`,
      {
        connection: this.name,
        driver: this.tech,
        given,
        hint: 'With connectionScope request the client opens for each request and closes after it; at start there is no request, so the connection cannot be eager.',
        fix: `Leave eager out of the options of the "${this.name}" connection (or set it false) and unset BUCKET_EAGER and BUCKET_<DRIVER>_EAGER, or use connectionScope process.`,
      },
    );
  }

  /**
   * Refuses `shouldCreate` on a connection with the request scope: creating the bucket is a step of
   * the deploy, not of a request.
   * @throws {DeveloperError} `leyyo.bucket.create-request`.
   */
  private _refuseCreateRequest(): never {
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.bucket.create-request',
      `${driver} (${this.name}) opens a client per request and cannot create its bucket at start`,
      {
        connection: this.name,
        driver: this.tech,
        hint: 'shouldCreate creates the bucket at bootstrap, so it opens the connection at start; with connectionScope request the client opens for each request and closes after it, and a request is no place to create a bucket.',
        fix: `Create the bucket of the "${this.name}" connection in a deploy or migration step and leave shouldCreate out of its options (or set it false), or use connectionScope process.`,
      },
    );
  }

  /** Warns once per operation that `canOverwrite: false` only checks the key first here. */
  private _warnCheckedCreate(op: 'put' | 'copy'): void {
    if (this._checkedCreates.has(op)) {
      return;
    }
    this._checkedCreates.add(op);
    log.warn(
      'canOverwrite: false is not atomic on this storage: the key is checked first, so two writers at the same moment may both win',
      { bucket: this.name, driver: this.tech, op },
    );
  }

  /** Whether a time in milliseconds fits a timer: a whole number from 0 to 2147483647. */
  private _isTimerTime(ms: number): boolean {
    return Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_TIMER_MS;
  }

  /**
   * Runs an operation and measures it for `bucketMetrics`: its count by result and its duration.
   * The labels are the connection and the operation, never a key, a prefix or metadata.
   */
  private async _measure<T>(op: BucketOperation, work: () => Promise<T>): Promise<T> {
    const outcome = this._begin(op);
    try {
      const result = await work();
      outcome.done();
      return result;
    } catch (e) {
      outcome.failed(e);
      throw e;
    }
  }

  /**
   * Starts the measure of an operation; its `done` or `failed` records the count, the duration
   * and the report to the health of the connection. An optional connection that is down fails
   * the operation at once (not the ping, which tells whether it is back, nor the open of the host).
   */
  private _begin(op: BucketOperation): { done(): void; failed(e: unknown): void } {
    const connection = op === 'connect' ? undefined : connections.find('bucket', this.name);
    if (op !== 'ping') {
      connection?.assertUp();
    }
    const startedAt = performance.now();
    const seconds = (): number => (performance.now() - startedAt) / 1000;
    return {
      done: () => {
        bucketMetrics.measured(this.name, op, 'ok', seconds());
        connection?.report();
      },
      failed: (e) => {
        connection?.report(e);
        const result =
          e instanceof BucketObjectNotFoundError
            ? 'not-found'
            : e instanceof BucketConflictError
              ? 'conflict'
              : 'error';
        bucketMetrics.measured(this.name, op, result, seconds());
      },
    };
  }
}
