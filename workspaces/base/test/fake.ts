import type { HookSet } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketNotFoundError,
  BucketUnavailableError,
  type BucketErrorClass,
  BucketSetup,
  type BucketOptions,
  type BucketSettings,
  type BucketWrite,
  type BucketHook,
} from '@leyyo/bucket';
import { BucketMemory, type MemoryObjects } from '@leyyo/bucket/testing';

/** An error of the fake library, with the kind the fake maps it by. */
export class FakeLibraryError extends Error {
  readonly kind: 'auth' | 'missing-bucket' | 'network' | 'other';

  constructor(kind: 'auth' | 'missing-bucket' | 'network' | 'other', message = '') {
    super(message);
    this.kind = kind;
  }
}

const CLASSES: Readonly<Record<FakeLibraryError['kind'], BucketErrorClass | undefined>> = {
  auth: BucketAuthenticationError,
  'missing-bucket': BucketNotFoundError,
  network: BucketUnavailableError,
  other: undefined,
};

/** A memory bucket whose next write or check fails with a library error, for the base tests. */
export class FakeBucket extends BucketMemory {
  /** When set, the next write fails with it. */
  failWrite: Error | undefined;
  /** When set, every bucket check (connect, ping) fails with it. */
  failCheck: Error | undefined;

  static override create(name?: string): BucketSetup<FakeBucket, BucketOptions> {
    return new BucketSetup<FakeBucket, BucketOptions>(
      name,
      (settings, n, _library, hooks) => new FakeBucket(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: BucketSettings<BucketOptions, BucketOptions>,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(name, settings, hooks);
  }

  protected override checkBucket(): Promise<void> {
    return this.failCheck === undefined ? Promise.resolve() : Promise.reject(this.failCheck);
  }

  protected override writeObject(
    native: MemoryObjects,
    key: string,
    write: BucketWrite,
  ): Promise<string> {
    const failure = this.failWrite;
    this.failWrite = undefined;
    return failure === undefined ? super.writeObject(native, key, write) : Promise.reject(failure);
  }

  protected override errorClassOf(e: unknown): BucketErrorClass | undefined {
    return e instanceof FakeLibraryError ? CLASSES[e.kind] : undefined;
  }
}

/** Another driver class, for the class checks of the pool. */
export class OtherBucket extends FakeBucket {
  static override create(name?: string): BucketSetup<FakeBucket, BucketOptions> {
    return new BucketSetup<FakeBucket, BucketOptions>(
      name,
      (settings, n, _library, hooks) => new OtherBucket(n, settings, hooks),
      undefined,
    );
  }
}
