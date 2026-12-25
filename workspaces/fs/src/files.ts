import type { Readable, Writable } from 'node:stream';
import type { BucketErrorClass } from '@leyyo/bucket';

/** What `stat` knows of a path. */
export interface BucketFsStat {
  /** Whether it is a regular file. */
  readonly isFile: boolean;
  /** Whether it is a directory. */
  readonly isDirectory: boolean;
  /** The size in bytes. */
  readonly size: number;
  /** The time of the last change. */
  readonly mtime: Date;
  /** The device the path is on; `undefined` where the file system does not tell it. */
  readonly device?: number | undefined;
}

/** An entry of a directory. */
export interface BucketFsEntry {
  /** The name, without the directory. */
  readonly name: string;
  /** Whether it is a regular file. */
  readonly isFile: boolean;
  /** Whether it is a directory. */
  readonly isDirectory: boolean;
}

/** What `concat` of `BucketFsFiles` works under. */
export interface BucketFsConcat {
  /**
   * Every request of the copy to the file system (an open, a read, a write, the close of the
   * target) goes through it: it gives the request's answer, or fails when the request takes
   * longer than the bucket allows (`requestTimeoutMs`), and the copy ends with that failure.
   */
  readonly within: <T>(request: Promise<T>) => Promise<T>;
  /** Stops the copy between two pieces, with the signal's reason. */
  readonly signal?: AbortSignal;
}

/**
 * The file operations `BucketFs` works with, so the layout of the bucket is written once and runs
 * over the local file system or another one (SFTP). Missing paths are `undefined` or `false`
 * where the method says so; every other failure is thrown as the file system's own error and
 * mapped by `errorClassOf`.
 */
export interface BucketFsFiles {
  /** Joins path segments the way the file system does. */
  join(...parts: string[]): string;
  /** The parent of a path. */
  dirname(path: string): string;
  /** What the file system knows of a path, or `undefined` when it does not exist. */
  stat(path: string): Promise<BucketFsStat | undefined>;
  /** Creates a directory; with `isRecursive`, its missing parents too, and no error when it exists. */
  mkdir(path: string, isRecursive: boolean): Promise<void>;
  /**
   * Reads a file, or the bytes `start` to `end` (inclusive) of it. The stream emits `ready` once
   * the file is open (as Node's file streams do); `BucketFs` destroys one that does not open within
   * `requestTimeoutMs`.
   */
  createReadStream(
    path: string,
    range?: { readonly start: number; readonly end?: number },
  ): Readable;
  /** Writes a new file; fails when the path exists. The stream emits `ready` once the file is open. */
  createWriteStream(path: string): Writable;
  /**
   * Moves a file atomically on the same file system. With `canOverwrite` it replaces the target;
   * without it the move fails with an error that `errorClassOf` maps to `BucketConflictError`
   * when the target exists.
   */
  rename(from: string, to: string, canOverwrite: boolean): Promise<void>;
  /**
   * Where `rename` with `canOverwrite` leaves the replaced target when it is cut off halfway: a
   * file beside `from`, on a file system that has to move the target aside first; `undefined` where
   * the replace is one step. Optional: without it every replace is one step. `BucketFs` records it
   * before a write and brings the file back.
   */
  asideOf?(from: string): string | undefined;
  /** Copies a file into a new path. */
  copyFile(from: string, to: string): Promise<void>;
  /**
   * Writes the files of `sources`, in order, as the new file `target` (it fails when the path
   * exists) and gives the bytes written. Optional: a file system that has it copies without
   * streams (the local one: one buffer of 1 MiB, read and written in turn); without it `BucketFs`
   * reads and writes the files through `createReadStream` and `createWriteStream`.
   */
  concat?(sources: readonly string[], target: string, options: BucketFsConcat): Promise<number>;
  /**
   * Sets the time of the last change of a file to now; `false` when it does not exist. Optional:
   * without it `BucketFs` replaces the file with a copy of itself.
   */
  touch?(path: string): Promise<boolean>;
  /** Deletes a file; `false` when it did not exist. */
  unlink(path: string): Promise<boolean>;
  /** Deletes an empty directory; `false` when it is missing or not empty. */
  rmdir(path: string): Promise<boolean>;
  /** The entries of a directory, or `undefined` when it does not exist. */
  readdir(path: string): Promise<readonly BucketFsEntry[] | undefined>;
  /** A text file (UTF-8), or `undefined` when it does not exist. */
  readFile(path: string): Promise<string | undefined>;
  /** Writes a text file (UTF-8), replacing it. */
  writeFile(path: string, text: string): Promise<void>;
  /** Closes what the file system holds open (a connection); nothing for the local one. */
  close(): Promise<void>;
  /** The error class of an error of the file system; `undefined` for `BucketStorageError`. */
  errorClassOf(e: unknown): BucketErrorClass | undefined;
}
