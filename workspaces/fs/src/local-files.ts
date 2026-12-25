import { createReadStream, createWriteStream } from 'node:fs';
import {
  copyFile,
  link,
  open,
  type FileHandle,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketFullError,
  BucketObjectNotFoundError,
  BucketStorageError,
  BucketUnavailableError,
  type BucketErrorClass,
} from '@leyyo/bucket';
import type { BucketFsConcat, BucketFsEntry, BucketFsFiles, BucketFsStat } from './files.ts';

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
  // The file system is there and its reads go on: no room, and too many files open in the process.
  ENOSPC: BucketFullError,
  EDQUOT: BucketFullError,
  EMFILE: BucketStorageError,
  ENFILE: BucketStorageError,
  EBUSY: BucketUnavailableError,
  EIO: BucketUnavailableError,
  ETIMEDOUT: BucketUnavailableError,
  ESTALE: BucketUnavailableError,
};

/** The bytes `concat` reads and writes at a time, in one buffer it uses again. */
const PIECE_BYTES = 1024 * 1024;

/** Codes of a path that does not exist (or has a file where a directory is expected). */
const MISSING = new Set(['ENOENT', 'ENOTDIR']);

/** The local file system through `node:fs`: a disk, or an NFS or SMB mount. */
class BucketFsLocalFilesImpl implements BucketFsFiles {
  join(...parts: string[]): string {
    return join(...parts);
  }

  dirname(path: string): string {
    return dirname(path);
  }

  async stat(path: string): Promise<BucketFsStat | undefined> {
    try {
      const found = await stat(path);
      return {
        isFile: found.isFile(),
        isDirectory: found.isDirectory(),
        size: found.size,
        mtime: found.mtime,
        device: found.dev,
      };
    } catch (e) {
      this._assertMissing(e);
      return undefined;
    }
  }

  async mkdir(path: string, isRecursive: boolean): Promise<void> {
    try {
      await mkdir(path, { recursive: isRecursive });
    } catch (e) {
      if (this._codeOf(e) !== 'EEXIST') {
        throw e;
      }
    }
  }

  createReadStream(
    path: string,
    range?: { readonly start: number; readonly end?: number },
  ): Readable {
    return createReadStream(path, {
      ...(range === undefined ? {} : { start: range.start }),
      ...(range?.end === undefined ? {} : { end: range.end }),
    });
  }

  createWriteStream(path: string): Writable {
    return createWriteStream(path, { flags: 'wx' });
  }

  async rename(from: string, to: string, canOverwrite: boolean): Promise<void> {
    if (canOverwrite) {
      await rename(from, to);
      return;
    }
    // link() fails when the target exists, so two writers never both win.
    await link(from, to);
    await unlink(from).catch(() => undefined);
  }

  async copyFile(from: string, to: string): Promise<void> {
    await copyFile(from, to);
  }

  async concat(
    sources: readonly string[],
    target: string,
    options: BucketFsConcat,
  ): Promise<number> {
    const { within, signal } = options;
    const buffer = Buffer.allocUnsafeSlow(PIECE_BYTES);
    let size = 0;
    const output = await within(open(target, 'wx'));
    try {
      for (const source of sources) {
        const input = await within(open(source, 'r'));
        try {
          for (;;) {
            signal?.throwIfAborted();
            const { bytesRead } = await within(input.read(buffer, 0, PIECE_BYTES, null));
            if (bytesRead === 0) {
              break;
            }
            let written = 0;
            while (written < bytesRead) {
              const answer = await within(output.write(buffer, written, bytesRead - written, null));
              written += answer.bytesWritten;
            }
            size += bytesRead;
          }
        } finally {
          this._release(input);
        }
      }
    } catch (e) {
      this._release(output);
      throw e;
    }
    // A file system may report a failed write only here (NFS), so the close is part of the copy.
    await within(output.close());
    return size;
  }

  async unlink(path: string): Promise<boolean> {
    try {
      await unlink(path);
      return true;
    } catch (e) {
      this._assertMissing(e);
      return false;
    }
  }

  async touch(path: string): Promise<boolean> {
    const now = new Date();
    try {
      await utimes(path, now, now);
      return true;
    } catch (e) {
      this._assertMissing(e);
      return false;
    }
  }

  async rmdir(path: string): Promise<boolean> {
    try {
      await rmdir(path);
      return true;
    } catch {
      return false;
    }
  }

  async readdir(path: string): Promise<readonly BucketFsEntry[] | undefined> {
    try {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.map((i) => ({
        name: i.name,
        isFile: i.isFile(),
        isDirectory: i.isDirectory(),
      }));
    } catch (e) {
      this._assertMissing(e);
      return undefined;
    }
  }

  async readFile(path: string): Promise<string | undefined> {
    try {
      return await readFile(path, 'utf8');
    } catch (e) {
      this._assertMissing(e);
      return undefined;
    }
  }

  async writeFile(path: string, text: string): Promise<void> {
    await writeFile(path, text);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  errorClassOf(e: unknown): BucketErrorClass | undefined {
    const code = this._codeOf(e);
    return code === undefined ? undefined : CODES[code];
  }

  /**
   * Closes a file nobody waits for: a close waits for the file's request under way, which on a
   * hung mount never ends, and a file only read (or of a copy that failed) has nothing to report.
   */
  private _release(file: FileHandle): void {
    file.close().catch(() => undefined);
  }

  /** Throws an error again unless it is one of a missing path. */
  private _assertMissing(e: unknown): void {
    const code = this._codeOf(e);
    if (code === undefined || !MISSING.has(code)) {
      throw e;
    }
  }

  /** The `code` of a Node.js error. */
  private _codeOf(e: unknown): string | undefined {
    return typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string'
      ? e.code
      : undefined;
  }
}

/** The local file system, the files of `BucketFs`. */
export const bucketFsLocalFiles: BucketFsFiles = new BucketFsLocalFilesImpl();
