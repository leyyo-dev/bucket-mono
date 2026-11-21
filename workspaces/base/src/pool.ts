import { DeveloperError, type HookTransport, type HookAddOptions, testResets } from '@leyyo/core';
import { BUCKET_DEFAULT_NAME, type BucketBase } from './base.ts';
import { bucketHooks, type BucketHook } from './hooks.ts';

/**
 * A class of buckets, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export interface BucketBaseClass<D extends BucketBase> {
  /** The prototype every connection of the class has. */
  readonly prototype: D;
  /** The class name, for messages. */
  readonly name: string;
}

/** The buckets of the process, by name. */
export interface BucketPool {
  /**
   * The connection of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.bucket.not-found` when there is none.
   */
  get(name?: string): BucketBase;
  /**
   * The connection of the name, typed by its class (`main` when no name is given).
   * @throws {DeveloperError} `leyyo.bucket.not-found` when there is none, `leyyo.bucket.wrong-class`
   * when it is of another class.
   */
  get<D extends BucketBase>(cls: BucketBaseClass<D>, name?: string): D;
  /** The connection of the name, or `undefined`. */
  find(name?: string): BucketBase | undefined;
  /** Every connection, in the order they were attached. */
  list(): BucketBase[];
  /**
   * Attaches a hook (`docs/hooks.md` of leyyo/common-mono): a `BucketHook`, or a transport whose
   * `send` takes `bucket.opened` and `bucket.closed`. Every hook gets every event; secrets of the
   * driver's config go out as digests made with `options.digestKey`, else they are left out.
   * It reaches every connection without hooks of its own (`.hook(...)` of its setup); with
   * `options.override` also those, and their own hooks are skipped then. Only the application
   * attaches.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(hook: BucketHook | HookTransport, options?: HookAddOptions): void;
  /** Only for tests: forgets every connection, setup and hook without closing them. */
  $testReset(): void;
  /**
   * Members only leyyo packages use.
   * @internal
   */
  readonly $leyyo: BucketPoolLeyyo;
}

/**
 * The members of `BucketPool` only leyyo packages use: its `$leyyo` view.
 * @internal
 */
interface BucketPoolLeyyo {
  /** Remembers a setup until it is attached. */
  track(setup: object): void;

  /** Forgets a setup that was built outside the pool (`BucketSetup.$leyyo.build()`). */
  untrack(setup: object): void;

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.bucket.duplicate-name`.
   */
  add(setup: object, bucket: BucketBase): void;

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  verify(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
class BucketPoolImpl implements BucketPool {
  private _view: BucketPoolLeyyo | undefined;

  /**
   * Members only leyyo packages use.
   * @internal
   */
  get $leyyo(): BucketPoolLeyyo {
    this._view ??= {
      track: (setup) => {
        this._track(setup);
      },
      untrack: (setup) => {
        this._untrack(setup);
      },
      add: (setup, bucket) => {
        this._add(setup, bucket);
      },
      verify: () => {
        this._verify();
      },
    };
    return this._view;
  }

  private readonly _buckets = new Map<string, BucketBase>();
  private readonly _pending = new Set<object>();

  /** The connection of the name. */
  get(name?: string): BucketBase;
  /** The connection of the name, typed by its class. */
  get<D extends BucketBase>(cls: BucketBaseClass<D>, name?: string): D;
  get<D extends BucketBase>(
    clsOrName?: string | BucketBaseClass<D>,
    name?: string,
  ): BucketBase | D {
    const cls = typeof clsOrName === 'string' ? undefined : clsOrName;
    const given = (typeof clsOrName === 'string' ? clsOrName : name) ?? BUCKET_DEFAULT_NAME;
    const found = this._buckets.get(given);
    if (found === undefined) {
      throw new DeveloperError('leyyo.bucket.not-found', 'No bucket of this name', {
        name: given,
        hint: 'Only the buckets of setups made in the application are in the pool, under the name given to the setup (main without one).',
        fix: `Create the bucket's setup with this name, e.g. BucketS3.named('${given}').configure(BUCKET_S3_CONFIG), or ask for a name that was given.`,
      });
    }
    if (cls !== undefined && !Object.prototype.isPrototypeOf.call(cls.prototype, found)) {
      throw new DeveloperError(
        'leyyo.bucket.wrong-class',
        'The bucket of this name is of another class',
        {
          name: given,
          expected: cls.name,
          actual: found.constructor.name,
          hint: 'A name belongs to one bucket; asking for it with a class checks that the bucket is of that class.',
          fix: `Ask with the bucket's own class, buckets.get(${found.constructor.name}, '${given}'), or with BucketBase; or use the name of the ${cls.name} bucket.`,
        },
      );
    }
    return found;
  }

  find(name = BUCKET_DEFAULT_NAME): BucketBase | undefined {
    return this._buckets.get(name);
  }

  list(): BucketBase[] {
    return [...this._buckets.values()];
  }

  hook(hook: BucketHook | HookTransport, options?: HookAddOptions): void {
    bucketHooks.add(hook, options);
  }

  $testReset(): void {
    this._buckets.clear();
    this._pending.clear();
    bucketHooks.$testReset();
  }

  /** Remembers a setup until it is attached. */
  private _track(setup: object): void {
    this._pending.add(setup);
  }

  /** Forgets a setup that was built outside the pool (`BucketSetup.$leyyo.build()`). */
  private _untrack(setup: object): void {
    this._pending.delete(setup);
  }

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.bucket.duplicate-name`.
   */
  private _add(setup: object, bucket: BucketBase): void {
    this._pending.delete(setup);
    if (this._buckets.has(bucket.name)) {
      throw new DeveloperError(
        'leyyo.bucket.duplicate-name',
        'A bucket of this name is already attached',
        {
          name: bucket.name,
          hint: 'Buckets are looked up and injected by name, so every name is attached once.',
          fix: `Give the other setup another name: ${bucket.constructor.name}.named('other-name').configure(...); a setup without a name is main.`,
        },
      );
    }
    this._buckets.set(bucket.name, bucket);
  }

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  private _verify(): void {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
  }
}

/** The buckets of the process: `buckets.get('reports')`. */
export const buckets: BucketPool = new BucketPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.bucket.buckets', () => {
  buckets.$testReset();
});
