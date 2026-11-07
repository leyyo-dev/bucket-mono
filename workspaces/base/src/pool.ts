import { DeveloperError } from '@leyyo/core';
import type { Bucket } from './bucket.ts';

/**
 * A class of buckets, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export interface BucketClass<D extends Bucket> {
  /** The prototype every connection of the class has. */
  readonly prototype: D;
  /** The class name, for messages. */
  readonly name: string;
}

/** The buckets of the process, by name. */
export interface BucketPool {
  /**
   * The connection of the name (`default` when none is given).
   * @throws {DeveloperError} `leyyo.bucket.not-found` when there is none.
   */
  get(name?: string): Bucket;
  /**
   * The connection of the name, typed by its class (`default` when no name is given).
   * @throws {DeveloperError} `leyyo.bucket.not-found` when there is none, `leyyo.bucket.wrong-class`
   * when it is of another class.
   */
  get<D extends Bucket>(cls: BucketClass<D>, name?: string): D;
  /** The connection of the name, or `undefined`. */
  find(name?: string): Bucket | undefined;
  /** Every connection, in the order they were attached. */
  list(): Bucket[];
  /** Only for tests: forgets every connection and setup without closing them. */
  $testReset(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
export class BucketPoolImpl implements BucketPool {
  private readonly _buckets = new Map<string, Bucket>();
  private readonly _pending = new Set<object>();

  /** The connection of the name. */
  get(name?: string): Bucket;
  /** The connection of the name, typed by its class. */
  get<D extends Bucket>(cls: BucketClass<D>, name?: string): D;
  get<D extends Bucket>(clsOrName?: string | BucketClass<D>, name?: string): Bucket | D {
    const cls = typeof clsOrName === 'string' ? undefined : clsOrName;
    const given = (typeof clsOrName === 'string' ? clsOrName : name) ?? 'default';
    const found = this._buckets.get(given);
    if (found === undefined) {
      throw new DeveloperError('leyyo.bucket.not-found', 'No bucket of this name', {
        name: given,
      });
    }
    if (cls !== undefined && !Object.prototype.isPrototypeOf.call(cls.prototype, found)) {
      throw new DeveloperError(
        'leyyo.bucket.wrong-class',
        'The bucket of this name is of another class',
        { name: given, expected: cls.name, actual: found.constructor.name },
      );
    }
    return found;
  }

  find(name = 'default'): Bucket | undefined {
    return this._buckets.get(name);
  }

  list(): Bucket[] {
    return [...this._buckets.values()];
  }

  $testReset(): void {
    this._buckets.clear();
    this._pending.clear();
  }

  /** Remembers a setup until it is attached. */
  track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.bucket.duplicate-name`.
   */
  add(setup: object, bucket: Bucket): void {
    this._pending.delete(setup);
    if (this._buckets.has(bucket.name)) {
      throw new DeveloperError(
        'leyyo.bucket.duplicate-name',
        'A bucket of this name is already attached',
        { name: bucket.name },
      );
    }
    this._buckets.set(bucket.name, bucket);
  }

  /**
   * Stops the start when a setup was created and never attached.
   * @throws {DeveloperError} `leyyo.bucket.not-attached`.
   */
  verify(): void {
    if (this._pending.size > 0) {
      throw new DeveloperError(
        'leyyo.bucket.not-attached',
        'A bucket setup was created but never attached',
        { count: this._pending.size },
      );
    }
  }
}

/** The buckets of the process: `buckets.get('avatars')`. */
export const buckets: BucketPool = new BucketPoolImpl();
