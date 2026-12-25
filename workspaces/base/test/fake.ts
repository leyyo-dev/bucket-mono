import { Readable } from 'node:stream';
import type { HookSet } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketNotFoundError,
  BucketQuotaError,
  BucketTimeoutError,
  BucketUnavailableError,
  type BucketErrorClass,
  BucketSetup,
  type BucketRead,
  type BucketOptions,
  type BucketRange,
  type BucketSettings,
  type BucketWrite,
  type BucketHook,
  type BucketPart,
} from '@leyyo/bucket';
import { BucketMemory, type MemoryObjects } from '@leyyo/bucket/testing';

/** The kinds of error the fake library throws; the fake bucket maps them. */
export type FakeKind = 'auth' | 'missing-bucket' | 'network' | 'timeout' | 'quota' | 'other';

/** An error of the fake library, with the kind the fake maps it by: a native error, like a library's. */
export type FakeLibraryError = Error & {
  readonly name: 'FakeLibraryError';
  readonly kind: FakeKind;
};

/** Creates an error of the fake library. */
export function fakeLibraryError(kind: FakeKind, message = ''): FakeLibraryError {
  return Object.assign(new Error(message), { name: 'FakeLibraryError' as const, kind });
}

/** Whether `e` is an error of the fake library; matched by its name, like a library's class. */
function isFakeLibraryError(e: unknown): e is FakeLibraryError {
  return e instanceof Error && e.name === 'FakeLibraryError';
}

const CLASSES: Readonly<Record<FakeKind, BucketErrorClass | undefined>> = {
  auth: BucketAuthenticationError,
  'missing-bucket': BucketNotFoundError,
  network: BucketUnavailableError,
  timeout: BucketTimeoutError,
  quota: BucketQuotaError,
  other: undefined,
};

/** A memory bucket whose next write or check fails with a library error, for the base tests. */
export class FakeBucket extends BucketMemory {
  /** When set, the next write fails with it. */
  failWrite: Error | undefined;
  /** When set, every bucket check (connect, ping) fails with it. */
  failCheck: Error | undefined;
  /** When set, `open` waits for it. */
  openGate: Promise<void> | undefined;
  /** When set, the open bucket's server does not answer, as after a network cut or a restart. */
  isDropped = false;
  /** How many times `open` ran. */
  opens = 0;
  /** How many times `shut` ran. */
  shuts = 0;
  /** When set, `shut` fails with it. */
  failClose: Error | undefined;
  /** When set, the next read gives it as the body, with the info of the stored object. */
  nextBody: Readable | undefined;
  /** Whether that body is one the library decoded. */
  isNextDecoded = false;
  /** Whether it has the multipart uploads of the memory bucket; `false` acts a driver without. */
  hasParts = true;
  /** When set, writes, parts, copies and completions wait for it, as a hung storage would. */
  writeGate: Promise<void> | undefined;
  /** The signal each write, part, copy and completion got, by its op. */
  readonly signals: [string, AbortSignal | undefined][] = [];

  override get hasMultipart(): boolean {
    return this.hasParts;
  }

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

  protected override async open(): Promise<MemoryObjects> {
    this.opens += 1;
    await this.openGate;
    return super.open();
  }

  protected override shut(): Promise<void> {
    this.shuts += 1;
    return this.failClose === undefined ? super.shut() : Promise.reject(this.failClose);
  }

  protected override checkBucket(): Promise<void> {
    if (this.isDropped) {
      return Promise.reject(fakeLibraryError('network', 'dropped'));
    }
    return this.failCheck === undefined ? Promise.resolve() : Promise.reject(this.failCheck);
  }

  protected override writeObject(
    native: MemoryObjects,
    key: string,
    write: BucketWrite,
  ): Promise<string> {
    if (this.isDropped) {
      return Promise.reject(fakeLibraryError('network', 'dropped'));
    }
    const failure = this.failWrite;
    this.failWrite = undefined;
    if (failure !== undefined) {
      return Promise.reject(failure);
    }
    this.signals.push(['put', write.signal]);
    return this._gated(() => super.writeObject(native, key, write));
  }

  protected override copyObject(
    native: MemoryObjects,
    from: string,
    to: string,
    canOverwrite: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    this.signals.push(['copy', signal]);
    return this._gated(() => super.copyObject(native, from, to, canOverwrite));
  }

  protected override writePart(
    native: MemoryObjects,
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<string> {
    this.signals.push(['part', signal]);
    return this._gated(() => super.writePart(native, key, uploadId, partNumber, bytes));
  }

  protected override completeParts(
    native: MemoryObjects,
    key: string,
    uploadId: string,
    parts: readonly BucketPart[],
    signal?: AbortSignal,
  ): Promise<string> {
    this.signals.push(['complete', signal]);
    return this._gated(() => super.completeParts(native, key, uploadId, parts));
  }

  /** The work once `writeGate` opens. */
  private async _gated(work: () => Promise<string>): Promise<string> {
    await this.writeGate;
    return work();
  }

  protected override async readObject(
    native: MemoryObjects,
    key: string,
    range?: BucketRange,
  ): Promise<BucketRead> {
    if (this.isDropped) {
      throw fakeLibraryError('network', 'dropped');
    }
    const object = await super.readObject(native, key, range);
    const body = this.nextBody;
    this.nextBody = undefined;
    if (body === undefined) {
      return object;
    }
    await object.body.cancel();
    const isDecoded = this.isNextDecoded;
    this.isNextDecoded = false;
    return {
      info: object.info,
      isDecoded,
      body: Readable.toWeb(body) as ReadableStream<Uint8Array>,
    };
  }

  protected override errorClassOf(e: unknown): BucketErrorClass | undefined {
    return isFakeLibraryError(e) ? CLASSES[e.kind] : undefined;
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
