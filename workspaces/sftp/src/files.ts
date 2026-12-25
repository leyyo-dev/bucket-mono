import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BaseError, DeveloperError, logger, networkErrors } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketReportedError,
  BucketTimeoutError,
  BucketUnavailableError,
  type BucketErrorClass,
} from '@leyyo/bucket';
import type { BucketFsEntry, BucketFsFiles, BucketFsStat } from '@leyyo/bucket-fs';
import { LegacyAuthenticationError, LegacyQuotaError, LegacyUnavailableError } from '@leyyo/legacy';
import type { Ssh2 } from '@leyyo/legacy-ssh';
import { ssh2 } from '@leyyo/legacy-ssh/sdk';
import type { LegacySftp } from '@leyyo/legacy-sftp';

const log = logger.named('leyyo.bucket.BucketSftpFiles');

// ssh2 comes with @leyyo/legacy-ssh, which re-exports it from its /sdk entry.
type SFTPWrapper = Ssh2.SFTPWrapper;
type Attributes = Ssh2.Attributes;

const { STATUS_CODE } = ssh2.utils.sftp;

/** The status codes of SFTP and their error classes; `FAILURE` is the storage's. */
const STATUSES: Readonly<Record<number, BucketErrorClass>> = {
  [STATUS_CODE.NO_SUCH_FILE]: BucketObjectNotFoundError,
  [STATUS_CODE.PERMISSION_DENIED]: BucketAuthenticationError,
  [STATUS_CODE.NO_CONNECTION]: BucketUnavailableError,
  [STATUS_CODE.CONNECTION_LOST]: BucketUnavailableError,
};

/** The file type bits of a mode. */
const TYPE_MASK = 0o170000;
const FILE = 0o100000;
const DIRECTORY = 0o040000;

/** The levels of ssh2's errors for a server that cannot be reached or that went away. */
const UNAVAILABLE_LEVELS: ReadonlySet<string> = new Set([
  'client-socket',
  'client-timeout',
  'client-dns',
  'protocol',
]);

/** Messages of ssh2 for a connection or a channel that is gone. */
const GONE = /^(Not connected|No response from server|Connection lost before handshake)/;

/** ssh2 throws this before sending a request when the server does not offer the extension. */
const UNSUPPORTED = 'Server does not support';

/** What ssh2's callbacks give: an error, or the value. */
type Callback<T> = (e: Error | null | undefined, value: T) => void;

/**
 * Reads a file of the SFTP channel: the channel is taken (the connection may come up again first)
 * when the stream starts; it emits `ready` once it is open.
 */
class SftpReader extends Readable {
  private readonly _open: () => Promise<Readable>;
  private _remote: Readable | undefined;

  constructor(open: () => Promise<Readable>) {
    super();
    this._open = open;
  }

  override _construct(callback: (e?: Error | null) => void): void {
    this._open().then(
      (remote) => {
        this._remote = remote;
        remote.on('data', (chunk: Buffer) => {
          if (!this.push(chunk)) {
            remote.pause();
          }
        });
        remote.on('end', () => this.push(null));
        remote.on('error', (e: Error) => this.destroy(e));
        remote.pause();
        callback();
        this.emit('ready');
      },
      (e: unknown) => {
        callback(e as Error);
      },
    );
  }

  override _read(): void {
    this._remote?.resume();
  }

  override _destroy(e: Error | null, callback: (e?: Error | null) => void): void {
    this._remote?.destroy();
    callback(e);
  }
}

/**
 * Writes a new file over the SFTP channel; it emits `ready` once it is open and finishes when the
 * server has closed the file, so a rename after it sees every byte. The close waits at most
 * `timeoutMs` when it is given; a server that does not answer it fails the write with
 * `BucketTimeoutError`.
 */
class SftpWriter extends Writable {
  private readonly _open: () => Promise<Writable>;
  private readonly _timeoutMs: number | undefined;
  private _remote: Writable | undefined;

  constructor(open: () => Promise<Writable>, timeoutMs: number | undefined) {
    super();
    this._open = open;
    this._timeoutMs = timeoutMs;
  }

  override _construct(callback: (e?: Error | null) => void): void {
    this._open().then(
      (remote) => {
        this._remote = remote;
        remote.on('error', (e: Error) => this.destroy(e));
        callback();
        this.emit('ready');
      },
      (e: unknown) => {
        callback(e as Error);
      },
    );
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (e?: Error | null) => void,
  ): void {
    this._remote?.write(chunk, (e) => {
      callback(e);
    });
  }

  override _final(callback: (e?: Error | null) => void): void {
    const remote = this._remote;
    if (remote === undefined) {
      callback();
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const onClose = (): void => {
      clearTimeout(timer);
      callback(remote.errored);
    };
    const ms = this._timeoutMs;
    if (ms !== undefined) {
      timer = setTimeout(() => {
        // A close the server never answers is a timeout of the write (dsr.10.2); the remote file
        // is dropped and the temporary one is removed by the bucket or its sweep.
        remote.off('close', onClose);
        remote.destroy();
        callback(
          new BucketReportedError(
            BucketTimeoutError,
            `Closing the file took more than ${String(ms)} ms`,
          ),
        );
      }, ms);
    }
    remote.once('close', onClose);
    remote.end();
  }

  override _destroy(e: Error | null, callback: (e?: Error | null) => void): void {
    if (this._remote?.destroyed === false) {
      this._remote.destroy();
    }
    callback(e);
  }
}

/**
 * The files of a bucket over the SFTP channel of a `LegacySftp` connection: the layout of
 * `BucketFs` on a remote folder. Paths are the server's (POSIX, relative to the login folder or
 * absolute). Each request waits at most `requestTimeoutMs` when it is given. A rename that replaces
 * a file is `posix-rename@openssh.com` (atomic); one that must not replace is the plain SFTP
 * rename, which OpenSSH makes with a hard link and which so refuses an existing target;
 * `probeRenames` finds a server that replaces it, where the target is checked first. Copies are
 * read and written through the connection: SFTP has no copy of its own that every server offers.
 */
export class BucketSftpFiles implements BucketFsFiles {
  private readonly _connection: LegacySftp;
  private readonly _isOwned: boolean;
  private readonly _timeoutMs: number | undefined;
  /** What the plain rename does with an existing target; `undefined` when the probe failed. */
  private _isRenameExclusive: boolean | undefined = true;
  /** Whether the probe saw `posix-rename@openssh.com` work. */
  private _hasPosixRename = false;
  private _isProbed = false;

  /**
   * Takes the connection, whether the bucket owns it (and closes it) and how long a request may
   * take.
   */
  constructor(connection: LegacySftp, isOwned: boolean, timeoutMs: number | undefined) {
    this._connection = connection;
    this._isOwned = isOwned;
    this._timeoutMs = timeoutMs;
  }

  /** The error class of an error of SFTP, of ssh2 or of the SFTP connection. */
  static classOf(e: unknown): BucketErrorClass | undefined {
    if (e instanceof BucketReportedError) {
      return e.kind;
    }
    if (e instanceof LegacyUnavailableError) {
      return BucketUnavailableError;
    }
    if (e instanceof LegacyQuotaError) {
      // a limit of one request, never a lost connection
      return BucketTimeoutError;
    }
    if (e instanceof LegacyAuthenticationError) {
      return BucketAuthenticationError;
    }
    if (!(e instanceof Error) || e instanceof BaseError) {
      return undefined;
    }
    const { code, level } = e as Error & { code?: unknown; level?: unknown };
    if (typeof code === 'number') {
      return STATUSES[code];
    }
    if (
      level === 'client-authentication' ||
      (level === 'handshake' && e.message.startsWith('Host denied'))
    ) {
      return BucketAuthenticationError;
    }
    if (
      (typeof level === 'string' && UNAVAILABLE_LEVELS.has(level)) ||
      (typeof code === 'string' && networkErrors.codes.has(code)) ||
      GONE.test(e.message)
    ) {
      return BucketUnavailableError;
    }
    return undefined;
  }

  /**
   * The connection's own errors as errors the bucket maps: an error of `@leyyo/legacy` would pass
   * the bucket's mapping as it is, and a root `LegacySftp` refuses is a missing root of the bucket.
   */
  static fromConnection(e: unknown): unknown {
    if (e instanceof DeveloperError && e.code === 'leyyo.legacy.sftp.invalid-root') {
      return BucketReportedError.of(BucketNotFoundError, 'The root is missing or not a folder', e);
    }
    if (e instanceof BaseError && !(e instanceof DeveloperError)) {
      const kind = BucketSftpFiles.classOf(e) ?? BucketUnavailableError;
      return BucketReportedError.of(kind, e.message, e);
    }
    return e;
  }

  /** The SFTP connection the files run on. */
  get connection(): LegacySftp {
    return this._connection;
  }

  /** Whether the bucket opened the connection itself and closes it. */
  get isOwned(): boolean {
    return this._isOwned;
  }

  /** Joins POSIX path segments. */
  join(...parts: string[]): string {
    return posix.join(...parts);
  }

  /** The parent of a POSIX path. */
  dirname(path: string): string {
    return posix.dirname(path);
  }

  /** The attributes of a path, links followed; no device (SFTP tells none). */
  async stat(path: string): Promise<BucketFsStat | undefined> {
    const stats = await this._missing(
      this._call<Attributes>((s, c) => {
        s.stat(path, c);
      }),
    );
    if (stats === undefined) {
      return undefined;
    }
    // A server may leave out any attribute.
    const { mode, size, mtime } = stats as Partial<Attributes>;
    const type = (mode ?? 0) & TYPE_MASK;
    return {
      isFile: type === FILE,
      isDirectory: type === DIRECTORY,
      size: size ?? 0,
      mtime: new Date((mtime ?? 0) * 1000),
      // SFTP tells no device.
      device: undefined,
    };
  }

  /** Creates a folder; with `isRecursive` its missing parents too. Fine when it is a folder. */
  async mkdir(path: string, isRecursive: boolean): Promise<void> {
    if (isRecursive) {
      await this._mkdirAll(path);
      return;
    }
    await this._mkdirOne(path);
  }

  /** Reads a file, or the bytes `start` to `end` (inclusive) of it. */
  createReadStream(
    path: string,
    range?: { readonly start: number; readonly end?: number },
  ): Readable {
    return new SftpReader(() =>
      this._opening(async () => {
        const sftp = await this._channel();
        return sftp.createReadStream(path, {
          ...(range === undefined ? {} : { start: range.start }),
          ...(range?.end === undefined ? {} : { end: range.end }),
        });
      }),
    );
  }

  /**
   * Writes a new file (`wx`): fails when the path exists. Its open and its close each wait at most
   * `requestTimeoutMs` when it is given.
   */
  createWriteStream(path: string): Writable {
    return new SftpWriter(
      () =>
        this._opening(async () => {
          const sftp = await this._channel();
          return sftp.createWriteStream(path, { flags: 'wx' });
        }),
      this._timeoutMs,
    );
  }

  /**
   * Whether the plain rename is known to refuse an existing target (`probeRenames`); `true` before
   * the probe, `false` when it could not tell.
   */
  get isRenameExclusive(): boolean {
    return this._isRenameExclusive === true;
  }

  /**
   * Finds out how the server renames, once, with two trial files in `folder`: OpenSSH refuses an
   * existing target of the plain rename, other servers (SFTPGo) replace it, and SFTP has no way to
   * ask. Servers refuse with different statuses, so the files tell, not the status. Never fails: a
   * probe that could not tell is logged, and the target is then checked before a rename.
   */
  async probeRenames(folder: string): Promise<void> {
    if (this._isProbed) {
      return;
    }
    this._isProbed = true;
    const [from, to] = [`${randomUUID()}-from`, `${randomUUID()}-to`].map((name) =>
      posix.join(folder, name),
    ) as [string, string];
    try {
      await this.writeFile(from, '');
      await this.writeFile(to, '');
      try {
        await this._plainRename(from, to);
        this._isRenameExclusive = false;
      } catch {
        // Refused, or replaced and told wrong.
        const isLeft = (await this.stat(from)) !== undefined;
        this._isRenameExclusive = isLeft && (await this.stat(to)) !== undefined;
      }
      if (this._isRenameExclusive) {
        await this._posixRename(from, to);
        this._hasPosixRename = true;
      }
    } catch (e) {
      if (!this._isUnsupported(e)) {
        this._isRenameExclusive = undefined;
        log.warn(
          'how the SFTP server renames could not be found out; a target is checked before a rename, which is not atomic',
          e,
          { folder },
        );
      }
    } finally {
      await this.unlink(from).catch(() => undefined);
      await this.unlink(to).catch(() => undefined);
    }
  }

  /**
   * Where a replace leaves the old file when it is cut off halfway: beside the file that moves;
   * `undefined` on a server that replaces in one step (`posix-rename@openssh.com`, or a plain
   * rename that replaces).
   */
  asideOf(from: string): string | undefined {
    return this._hasPosixRename || this._isRenameExclusive === false ? undefined : `${from}-old`;
  }

  /**
   * Moves a file. Replacing, with `posix-rename@openssh.com` (atomic); on a server without it, with
   * the plain rename where that replaces, else by moving the target aside first and back when the
   * move fails, so the old file is never lost (it is missing for a moment). Without `canOverwrite`,
   * with the plain rename, which refuses an existing target (`BucketConflictError`); where it would
   * replace, the target is checked first, which is not atomic (`isRenameExclusive`).
   */
  async rename(from: string, to: string, canOverwrite: boolean): Promise<void> {
    if (canOverwrite) {
      await this._replace(from, to);
      return;
    }
    if (!this.isRenameExclusive && (await this.stat(to)) !== undefined) {
      throw new BucketReportedError(BucketConflictError, 'The target exists');
    }
    try {
      await this._plainRename(from, to);
    } catch (e) {
      // Servers refuse an existing target with different statuses, so the files tell.
      if (
        typeof (e as { code?: unknown } | undefined)?.code === 'number' &&
        (await this._areBothLeft(from, to))
      ) {
        throw BucketReportedError.of(BucketConflictError, 'The target exists', e);
      }
      throw e;
    }
  }

  /** Whether both files of a refused rename are still there; `false` when that cannot be asked. */
  private async _areBothLeft(from: string, to: string): Promise<boolean> {
    try {
      return (await this.stat(from)) !== undefined && (await this.stat(to)) !== undefined;
    } catch {
      return false;
    }
  }

  /** `rename` that replaces the target. */
  private async _replace(from: string, to: string): Promise<void> {
    try {
      await this._posixRename(from, to);
      return;
    } catch (e) {
      if (!this._isUnsupported(e)) {
        throw e;
      }
    }
    if (this._isRenameExclusive === false) {
      await this._plainRename(from, to);
      return;
    }
    // Beside the file that moves (the temporary folder). Cut off between the two renames, the old
    // file stays there: `BucketFs` knows the place from its intent (`asideOf`) and brings it back.
    const aside = `${from}-old`;
    const isAside =
      (await this._missing(this._plainRename(to, aside).then(() => true as const))) === true;
    try {
      await this._plainRename(from, to);
    } catch (e) {
      if (isAside) {
        await this._plainRename(aside, to).catch((f: unknown) => {
          log.warn('a file moved aside for an overwrite that failed could not be moved back', f, {
            file: to,
            aside,
          });
        });
      }
      throw e;
    }
    if (isAside) {
      await this.unlink(aside).catch(() => undefined);
    }
  }

  /** The atomic replace of OpenSSH; throws before sending where the server does not offer it. */
  private _posixRename(from: string, to: string): Promise<undefined> {
    return this._call<undefined>((s, c) => {
      s.ext_openssh_rename(from, to, (e) => {
        c(e, undefined);
      });
    });
  }

  /** Whether ssh2 did not send a request because the server does not offer its extension. */
  private _isUnsupported(e: unknown): boolean {
    return e instanceof Error && e.message.startsWith(UNSUPPORTED);
  }

  /** The rename of SFTP itself; what it does with an existing target is the server's. */
  private _plainRename(from: string, to: string): Promise<undefined> {
    return this._call<undefined>((s, c) => {
      s.rename(from, to, (e) => {
        c(e, undefined);
      });
    });
  }

  /**
   * Copies a file into a new path, read and written through the connection. Both ends are the
   * server, so a copy during which it sends or takes nothing for `requestTimeoutMs` (when given)
   * fails with `BucketTimeoutError`; a long copy that keeps moving is never cut.
   */
  async copyFile(from: string, to: string): Promise<void> {
    const source = this.createReadStream(from);
    const target = this.createWriteStream(to);
    const ms = this._timeoutMs;
    if (ms === undefined) {
      await pipeline(source, target);
      return;
    }
    const timer = setTimeout(() => {
      const e = new BucketReportedError(
        BucketTimeoutError,
        `The copy stalled for more than ${String(ms)} ms`,
      );
      source.destroy(e);
      target.destroy(e);
    }, ms);
    const watch = new Transform({
      transform(chunk: Buffer, _encoding, done): void {
        timer.refresh();
        done(null, chunk);
      },
    });
    try {
      await pipeline(source, watch, target);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Deletes a file; `false` when it did not exist. */
  async unlink(path: string): Promise<boolean> {
    const done = await this._missing(
      this._call<true>((s, c) => {
        s.unlink(path, (e) => {
          c(e, true);
        });
      }),
    );
    return done === true;
  }

  /** Sets the times of a file to now (of this machine); `false` when it does not exist. */
  async touch(path: string): Promise<boolean> {
    const now = new Date();
    const done = await this._missing(
      this._call<true>((s, c) => {
        s.utimes(path, now, now, (e) => {
          c(e, true);
        });
      }),
    );
    return done === true;
  }

  /** Deletes an empty folder; `false` when it is missing or not empty. */
  async rmdir(path: string): Promise<boolean> {
    try {
      await this._call<undefined>((s, c) => {
        s.rmdir(path, (e) => {
          c(e, undefined);
        });
      });
      return true;
    } catch {
      return false;
    }
  }

  /** The entries of a folder, without `.` and `..`; `undefined` when it does not exist. */
  async readdir(path: string): Promise<readonly BucketFsEntry[] | undefined> {
    const items = await this._missing(
      this._call<Ssh2.FileEntryWithStats[]>((s, c) => {
        s.readdir(path, c);
      }),
    );
    if (items === undefined) {
      return undefined;
    }
    return items
      .filter((i) => i.filename !== '.' && i.filename !== '..')
      .map((i) => {
        const type = ((i.attrs as Partial<Attributes>).mode ?? 0) & TYPE_MASK;
        return { name: i.filename, isFile: type === FILE, isDirectory: type === DIRECTORY };
      });
  }

  /** A text file (UTF-8), or `undefined` when it does not exist. */
  async readFile(path: string): Promise<string | undefined> {
    const content = await this._missing(
      this._call<Buffer>((s, c) => {
        s.readFile(path, c);
      }),
    );
    return content?.toString('utf8');
  }

  /** Writes a text file (UTF-8), replacing it. */
  async writeFile(path: string, text: string): Promise<void> {
    await this._call<undefined>((s, c) => {
      s.writeFile(path, text, (e) => {
        c(e, undefined);
      });
    });
  }

  /** Closes the connection when the bucket owns it; a shared one stays open. */
  async close(): Promise<void> {
    if (this._isOwned) {
      await this._connection.close();
    }
  }

  /** The error class of an error of the files. */
  errorClassOf(e: unknown): BucketErrorClass | undefined {
    return BucketSftpFiles.classOf(e);
  }

  /** Creates a folder with its missing parents, from the deepest that exists. */
  private async _mkdirAll(path: string): Promise<void> {
    const found = await this.stat(path);
    if (found?.isDirectory === true) {
      return;
    }
    const parent = posix.dirname(path);
    if (found === undefined && parent !== path && parent !== '.') {
      await this._mkdirAll(parent);
    }
    await this._mkdirOne(path);
  }

  /** Creates one folder; fine when it is a folder (made by someone else in the meantime). */
  private async _mkdirOne(path: string): Promise<void> {
    try {
      await this._call<undefined>((s, c) => {
        s.mkdir(path, (e) => {
          c(e, undefined);
        });
      });
    } catch (e) {
      if ((await this.stat(path))?.isDirectory !== true) {
        throw e;
      }
    }
  }

  /** The SFTP channel of the connection; an error of the connection is one the bucket maps. */
  private async _channel(): Promise<SFTPWrapper> {
    try {
      return await this._connection.$leyyo.channel();
    } catch (e) {
      throw BucketSftpFiles.fromConnection(e);
    }
  }

  /**
   * Opens a stream of the channel: the channel, then the remote file (ssh2's stream emits `ready`
   * once the server has opened it), within `requestTimeoutMs` (no limit without it); a stream that
   * opens after the time is destroyed.
   */
  private async _opening<S extends Readable | Writable>(open: () => Promise<S>): Promise<S> {
    const opening = open().then(
      (remote) =>
        new Promise<S>((resolve, reject) => {
          const onError = (e: Error): void => {
            reject(e);
          };
          remote.once('error', onError);
          remote.once('ready', () => {
            remote.off('error', onError);
            resolve(remote);
          });
        }),
    );
    const ms = this._timeoutMs;
    if (ms === undefined) {
      return opening;
    }
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // A slow open is a timeout of that call, never a server that is gone (dsr.10.2).
        reject(
          new BucketReportedError(BucketTimeoutError, `Opening took more than ${String(ms)} ms`),
        );
        void opening.then(
          (late) => late.destroy(),
          () => undefined,
        );
      }, ms);
    });
    try {
      return await Promise.race([opening, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The value of a request, or `undefined` for a path that does not exist. */
  private async _missing<T>(work: Promise<T>): Promise<T | undefined> {
    try {
      return await work;
    } catch (e) {
      if ((e as { code?: unknown } | undefined)?.code === STATUS_CODE.NO_SUCH_FILE) {
        return undefined;
      }
      throw e;
    }
  }

  /**
   * Calls a method of the SFTP channel that takes a callback, within `requestTimeoutMs`; its
   * synchronous throw rejects too.
   */
  private async _call<T>(work: (sftp: SFTPWrapper, callback: Callback<T>) => void): Promise<T> {
    const sftp = await this._channel();
    const request = new Promise<T>((resolve, reject) => {
      work(sftp, (e, value) => {
        if (e !== undefined && e !== null) {
          reject(e);
        } else {
          resolve(value);
        }
      });
    });
    const ms = this._timeoutMs;
    if (ms === undefined) {
      return request;
    }
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new BucketReportedError(
            BucketTimeoutError,
            `The request took more than ${String(ms)} ms`,
          ),
        );
      }, ms);
    });
    try {
      return await Promise.race([request, expired]);
    } finally {
      clearTimeout(timer);
    }
  }
}
