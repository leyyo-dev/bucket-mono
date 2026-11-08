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
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketObjectNotFoundError,
  BucketUnavailableError,
  type BucketErrorClass,
} from '@leyyo/bucket';
import type { BucketFsEntry, BucketFsFiles, BucketFsStat } from './files.ts';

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

  async unlink(path: string): Promise<boolean> {
    try {
      await unlink(path);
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
