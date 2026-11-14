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
  /** Copies a file into a new path. */
  copyFile(from: string, to: string): Promise<void>;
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
