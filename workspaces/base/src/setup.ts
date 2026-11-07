import { attachGuard, DeveloperError } from '@leyyo/core';
import type { Bucket } from './bucket.ts';
import { buckets, type BucketPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const bucketPool = buckets as BucketPoolImpl;

/** The options of `.bucket(...)`, the same for every driver. */
export interface BucketOptions {
  /**
   * The bucket in the storage: an S3 or GCS bucket, an Azure container, a folder under the root of
   * the file system driver.
   */
  readonly name: string;
  /**
   * A folder inside the bucket the connection works in, e.g. `tenants/acme`: every key is written
   * under it and read back without it, so several connections share one bucket.
   */
  readonly prefix?: string;
  /** Whether the bucket is created at bootstrap when it does not exist; `false` by default. */
  readonly shouldCreate?: boolean;
  /** How long a signed link stays valid when `signUrl` is given no time; 3600 by default. */
  readonly linkTtlSeconds?: number;
  /** How long one request to the storage may take; the library's default when missing. */
  readonly requestTimeoutMs?: number;
}

/** Options a setup collects, by setup method; a driver adds its own method's. */
export interface BucketSetupOptions {
  /** The options of `.bucket(...)`. */
  readonly bucket?: BucketOptions;
}

/** Creates the bucket from the collected options; a driver passes a closure over its constructor. */
export type BucketFactory<B extends Bucket, O extends object> = (
  options: Readonly<O>,
  name: string | undefined,
) => B;

/**
 * The setup of a bucket: `.bucket(...)`, the driver's own method, `.attach()`. Each method is
 * called at most once; a setup is attached once, and one never attached stops the start.
 */
export class BucketSetup<B extends Bucket, O extends BucketSetupOptions = BucketSetupOptions> {
  private readonly _name: string | undefined;
  private readonly _create: BucketFactory<B, O>;
  private readonly _options: Partial<O> = {};
  private _isUsed = false;

  /** Takes the name given to `create` and how the bucket is made. */
  constructor(name: string | undefined, create: BucketFactory<B, O>) {
    this._name = name;
    this._create = create;
    bucketPool.track(this);
  }

  /**
   * The Leyyo options: the bucket in the storage, its prefix, the link time, the same for every
   * driver.
   * @throws {DeveloperError} `leyyo.bucket.repeated-option`, `leyyo.bucket.attached`.
   */
  bucket(options: BucketOptions): this {
    return this.set('bucket', options);
  }

  /**
   * Creates the bucket connection and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.bucket.missing-options` without
   * `.bucket(...)` or a required driver method, `leyyo.bucket.attached`,
   * `leyyo.bucket.duplicate-name` and the checks of the connection.
   */
  attach(): B {
    this._assertOpen();
    attachGuard.check({ kind: 'bucket', name: this._name ?? 'default', owner: '@leyyo/bucket' });
    const missing = this.requiredMethods.find((m) => this._options[m] === undefined);
    if (missing !== undefined) {
      throw new DeveloperError(
        'leyyo.bucket.missing-options',
        'A bucket setup needs this method before .attach()',
        { name: this._name ?? 'default', method: String(missing) },
      );
    }
    this._isUsed = true;
    const bucket = this._create(this._options as O, this._name);
    bucketPool.add(this, bucket);
    return bucket;
  }

  /** The setup methods `.attach()` needs; `.bucket(...)` by default, nothing for the memory bucket. */
  protected readonly requiredMethods: readonly (keyof O)[] = ['bucket'];

  /**
   * Stores the options of one setup method.
   * @throws {DeveloperError} `leyyo.bucket.repeated-option`, `leyyo.bucket.attached`.
   */
  protected set<K extends keyof O>(key: K, value: O[K]): this {
    this._assertOpen();
    if (Object.hasOwn(this._options, key)) {
      throw new DeveloperError(
        'leyyo.bucket.repeated-option',
        `.${String(key)}() can be called once on a bucket setup`,
        { method: String(key) },
      );
    }
    this._options[key] = value;
    return this;
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.bucket.attached',
        'This bucket setup is already attached; create a new one',
      );
    }
  }
}
