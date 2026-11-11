import {
  attachGuard,
  connections,
  DeveloperError,
  HookSet,
  sourceSettings,
  type ConfigClass,
  type ConfigRef,
  type HookTransport,
  type TransportHookOptions,
} from '@leyyo/core';
import { BUCKET_DEFAULT_NAME, type BucketBase, type BucketSettings } from './base.ts';
import type { BucketHook } from './hooks.ts';
import { buckets, type BucketPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const bucketPool = buckets as BucketPoolImpl;

/**
 * Creates a bucket from where its settings come from, its name, `.native(...)` and its
 * own hooks (`.hook(...)`), which the driver passes on to `BucketBase`.
 */
export type BucketFactory<D extends BucketBase, O extends object, C extends object, L> = (
  settings: BucketSettings<O, C>,
  name: string,
  native: L | undefined,
  hooks: HookSet<BucketHook> | undefined,
) => D;

/**
 * What only the packages of leyyo use of a setup (`nam.1.6`).
 * @internal
 */
export interface BucketSetupLeyyo<D extends BucketBase> {
  /**
   * Creates the connection without adding it to the pool, for a package that owns it: no
   * `attachGuard`, no name in `buckets`; the package opens and closes it.
   * @throws {DeveloperError} `leyyo.bucket.missing-options`, `leyyo.bucket.no-config`,
   * `leyyo.bucket.attached`.
   */
  build(): D;
}

/**
 * The setup of a bucket: `.configure(...)` (required), `.native(...)` (optional),
 * `.hook(...)` (optional), `.attach()`. Each method but `.hook(...)` is called at most once; a setup is attached once; one left without `.attach()` is
 * attached at the start. `L` is the type of the library's own options.
 */
export class BucketSetup<D extends BucketBase, O extends object, C extends object = O, L = never> {
  private readonly _name: string;
  private readonly _create: BucketFactory<D, O, C, L>;
  private readonly _own: ConfigClass<C> | undefined;
  private _given: { readonly value: O | ConfigRef<C> } | undefined;
  private _native: { readonly value: L } | undefined;
  private _hooks: HookSet<BucketHook> | undefined;
  private _isUsed = false;
  private _isOptional = false;
  private _leyyo: BucketSetupLeyyo<D> | undefined;

  /**
   * Takes the name given to `create`, how the connection is made and the driver's own config class
   * (none for a driver without one).
   */
  constructor(
    name: string | undefined,
    create: BucketFactory<D, O, C, L>,
    own: ConfigClass<C> | undefined,
  ) {
    this._name = name ?? BUCKET_DEFAULT_NAME;
    this._create = create;
    this._own = own;
    attachGuard.check({
      kind: 'bucket',
      name: this._name,
      owner: '@leyyo/bucket',
      skipCreator: true,
    });
    bucketPool.track(this);
  }

  /**
   * The settings of the connection: its options (`{ name, endpoint }`), or its config, read
   * at bootstrap from the environment and the config files: the FQN token (`BUCKET_S3_CONFIG`),
   * the config class, or an arrow returning it. A connection named other than `main` reads
   * `<PREFIX>_<NAME>_*` (`BUCKET_S3_AVATARS_NAME`).
   * @throws {DeveloperError} `leyyo.bucket.repeated-option`, `leyyo.bucket.attached`.
   */
  configure(value: O | ConfigRef<C>): this {
    this._assertOpen();
    this._assertOnce(this._given, 'configure');
    this._given = { value };
    return this;
  }

  /**
   * The library's own options, which no environment variable carries (TLS objects, credential objects,
   * timeouts of the client). Leyyo's own settings win over them; the driver says which.
   * @throws {DeveloperError} `leyyo.bucket.repeated-option`, `leyyo.bucket.attached`.
   */
  native(options: L): this {
    this._assertOpen();
    this._assertOnce(this._native, 'native');
    this._native = { value: options };
    return this;
  }

  /**
   * Makes the connection optional: the application starts without it. When it cannot open, it is
   * logged once as down and tried again in the background; its operations fail at once with
   * `BucketUnavailableError` until it is back. Every connection is required otherwise.
   * @throws {DeveloperError} `leyyo.bucket.repeated-option`, `leyyo.bucket.attached`.
   */
  optional(): this {
    this._assertOpen();
    this._assertOnce(this._isOptional ? true : undefined, 'optional');
    this._isOptional = true;
    connections.markOptional('bucket', this._name);
    return this;
  }

  /**
   * Attaches a hook of this connection only (`docs/hooks.md` of leyyo/common-mono, section 1.1):
   * a `BucketHook`, or a transport whose `send` takes `bucket.opened` and `bucket.closed`. The only setup
   * method that may be called several times; each call adds a hook. A connection with hooks of its
   * own sends its events only to them, not to the defaults (`sourceHooks.hook` of `@leyyo/core`,
   * `buckets.hook`), unless a default was attached with `override`. Only the application attaches.
   * @throws {DeveloperError} `leyyo.bucket.attached`, `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(value: BucketHook | HookTransport, options?: TransportHookOptions): this {
    this._assertOpen();
    const hooks = this._hooks ?? new HookSet<BucketHook>('bucket', '@leyyo/bucket');
    hooks.add(value, options);
    this._hooks = hooks;
    return this;
  }

  /**
   * Creates the connection and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.bucket.missing-options` without
   * `.configure(...)`, `leyyo.bucket.no-config`, `leyyo.bucket.attached`,
   * `leyyo.bucket.duplicate-name` and the checks of the connection.
   */
  attach(): D {
    this._assertOpen();
    attachGuard.check({
      kind: 'bucket',
      name: this._name,
      owner: '@leyyo/bucket',
    });
    const bucket = this._build();
    bucketPool.add(this, bucket);
    return bucket;
  }

  /**
   * The view of the setup for the packages of leyyo.
   * @internal
   */
  get $leyyo(): BucketSetupLeyyo<D> {
    this._leyyo ??= {
      build: () => {
        this._assertOpen();
        const bucket = this._build();
        bucketPool.untrack(this);
        return bucket;
      },
    };
    return this._leyyo;
  }

  /** Creates the connection from what the setup was given. */
  private _build(): D {
    if (this._given === undefined) {
      throw new DeveloperError(
        'leyyo.bucket.missing-options',
        'A bucket setup needs .configure(...) before .attach()',
        {
          name: this._name,
          method: 'configure',
          hint: 'A connection is built from its settings: the options themselves or the config section read at bootstrap.',
          fix: `Configure the "${this._name}" setup before it is attached: .configure({ name, ... }) or .configure(BUCKET_S3_CONFIG) (the FQN of the driver's config).\nOr start with the static form: BucketS3.named('${this._name}').configure(...).`,
        },
      );
    }
    this._isUsed = true;
    const settings = sourceSettings.of(
      this._given.value,
      this._own,
      { area: 'bucket', name: this._name },
      BUCKET_DEFAULT_NAME,
    );
    return this._create(settings, this._name, this._native?.value, this._hooks);
  }

  private _assertOnce(value: unknown, method: string): void {
    if (value !== undefined) {
      throw new DeveloperError(
        'leyyo.bucket.repeated-option',
        `.${method}() can be called once on a bucket setup`,
        {
          method,
          hint: 'Each setup method sets one group of options; a second call would silently replace the first.',
          fix: `Pass everything in one .${method}(...) call on the "${this._name}" setup; for a second connection create another setup with another name.`,
        },
      );
    }
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.bucket.attached',
        'This bucket setup is already attached; create a new one',
        {
          hint: 'A setup builds its connection once, at .attach() or at bootstrap; changing it afterwards would not reach the connection.',
          fix: `Call .configure(...), .native(...) and .hook(...) before .attach() on the "${this._name}" setup; for another connection create a new setup, e.g. BucketS3.named('other-name').configure(...).`,
        },
      );
    }
  }
}
