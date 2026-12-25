/**
 * Which side a guard waits for: `read` times the storage while a download waits for its bytes (a
 * slow reader stops the timer); `write` times the storage while it takes no bytes of an upload,
 * and after the last byte until the upload is done.
 */
export type IdleGuardMode = 'read' | 'write';

/** What a guarded stream does besides passing the bytes. */
interface GuardedStreamOptions {
  /** The error the stream fails with for an error of its source; the error itself by default. */
  readonly errorOf?: (e: unknown) => unknown;
  /**
   * Called once when the stream is done: without an argument when its source ended or its reader
   * stopped reading, with the error when it failed.
   */
  readonly onSettle?: (e?: unknown) => void;
  /** The bytes the source has to give; one that ends before them fails with `cutError`. */
  readonly sizeBytes?: number;
  /** The error of a source that ended after `received` bytes, fewer than `sizeBytes`. */
  readonly cutError?: (received: number) => unknown;
}

/**
 * A web stream over a source that reads one chunk of the source for each read of its own reader,
 * with no buffer in between, so a guard sees when its reader waits for the source and when the
 * source waits for its reader. Cancelling it cancels the source; failing it does too.
 */
abstract class GuardedStream {
  /** The guarded bytes. */
  readonly readable: ReadableStream<Uint8Array>;
  private readonly _reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly _options: GuardedStreamOptions;
  private _controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  private _timer: NodeJS.Timeout | undefined;
  private _isStopped = false;
  private _isSettled = false;
  private _received = 0;

  /** Takes the source (it locks it) and what to do with its errors and its end. */
  protected constructor(source: ReadableStream<Uint8Array>, options: GuardedStreamOptions) {
    this._reader = source.getReader();
    this._options = options;
    this.readable = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this._controller = controller;
        },
        pull: (controller) => this._pull(controller),
        cancel: (reason: unknown) => this._cancel(reason),
      },
      // Nothing is read ahead: a chunk of the source is read only when the reader asks for one.
      { highWaterMark: 0 },
    );
  }

  /** Stops timing: the transfer is done or failed. */
  stop(): void {
    this._isStopped = true;
    this._disarm();
  }

  /** Fails the stream with `e` and cancels its source; nothing once the stream is done. */
  fail(e: unknown): void {
    if (this._isSettled) {
      return;
    }
    this._isSettled = true;
    this.stop();
    this._controller?.error(e);
    this._reader.cancel(e).catch(() => undefined);
    this._options.onSettle?.(e);
  }

  /** Before a read of the source: the reader waits for it. */
  protected abstract beforeRead(): void;
  /** After a chunk of the source went to the reader. */
  protected abstract afterChunk(): void;
  /** After the source ended and the stream closed. */
  protected abstract afterEnd(): void;

  /** Starts the timer when it does not run; `isWeak` lets the process end while it runs. */
  protected arm(ms: number, onFire: () => void, isWeak: boolean): void {
    if (this._timer !== undefined || this._isStopped) {
      return;
    }
    this._timer = setTimeout(() => {
      this._timer = undefined;
      onFire();
    }, ms);
    if (isWeak) {
      this._timer.unref();
    }
  }

  /** Stops the timer. */
  protected disarm(): void {
    this._disarm();
  }

  /** Reads one chunk of the source for the reader. */
  private async _pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    this.beforeRead();
    let result: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;
    try {
      result = await this._reader.read();
    } catch (e) {
      this.fail(this._options.errorOf === undefined ? e : this._options.errorOf(e));
      return;
    }
    // Failed or cancelled while the source was read: its read ended with the cancel.
    if (this._isSettled) {
      return;
    }
    if (result.done) {
      const { sizeBytes, cutError } = this._options;
      if (sizeBytes !== undefined && cutError !== undefined && this._received < sizeBytes) {
        this.fail(cutError(this._received));
        return;
      }
      this._isSettled = true;
      controller.close();
      this.afterEnd();
      this._options.onSettle?.();
      return;
    }
    this._received += result.value.byteLength;
    controller.enqueue(result.value);
    this.afterChunk();
  }

  /** The reader stopped reading: the source is cancelled and the timing stops. */
  private async _cancel(reason: unknown): Promise<void> {
    if (this._isSettled) {
      return;
    }
    this._isSettled = true;
    this.stop();
    this._options.onSettle?.();
    await this._reader.cancel(reason).catch(() => undefined);
  }

  /** Stops the timer. */
  private _disarm(): void {
    if (this._timer !== undefined) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
  }
}

/** What an idle guard needs besides its source. */
interface IdleGuardOptions extends GuardedStreamOptions {
  /** The limit in milliseconds, above 0. */
  readonly ms: number;
  /** The side it times. */
  readonly mode: IdleGuardMode;
  /** What it does when the limit is hit; usually `fail` with a timeout. */
  readonly onIdle: () => void;
}

/**
 * A web stream between a storage and its other side that passes the bytes as they are and calls
 * `onIdle` when the storage does nothing for `ms`: only while the storage is waited for, never
 * while the other side is slow, so a large or slow transfer is never cut, only a stalled one.
 * For a download the source is the storage and the reader the caller; for an upload the source
 * is the caller's body and the reader the storage.
 */
export class IdleGuard extends GuardedStream {
  private readonly _ms: number;
  private readonly _mode: IdleGuardMode;
  private readonly _onIdle: () => void;

  /** Takes the source and the limit, the side it times and what it does when hit. */
  constructor(source: ReadableStream<Uint8Array>, options: IdleGuardOptions) {
    super(source, options);
    this._ms = options.ms;
    this._mode = options.mode;
    this._onIdle = options.onIdle;
  }

  /** A download waits for the storage from here; an upload's storage asked for bytes. */
  protected beforeRead(): void {
    if (this._mode === 'read') {
      this.arm(this._ms, this._onIdle, false);
    } else {
      this.disarm();
    }
  }

  /** Bytes of the storage end a download's wait; an upload waits for the storage to take more. */
  protected afterChunk(): void {
    if (this._mode === 'read') {
      this.disarm();
    } else {
      this.arm(this._ms, this._onIdle, false);
    }
  }

  /**
   * A download that got every byte stops timing; an upload that passed every byte waits for the
   * storage's answer from now on, until `stop`.
   */
  protected afterEnd(): void {
    if (this._mode === 'read') {
      this.stop();
    } else {
      this.disarm();
      this.arm(this._ms, this._onIdle, false);
    }
  }
}

/** What an unread guard needs besides its source. */
interface UnreadGuardOptions extends GuardedStreamOptions {
  /** The limit in milliseconds; `0` or less never fails. */
  readonly ms: number;
  /** The error it fails with when the reader leaves the body unread for the limit. */
  readonly unreadError: () => unknown;
}

/**
 * A web stream between a download and its reader that passes the bytes as they are and fails with
 * `unreadError` when the reader takes no bytes for `ms` (from the start, or since its last chunk):
 * a body nobody reads (or stops reading) gives back what holds it open. A reader that keeps taking
 * bytes, however slowly, and a reader that waits for the storage are never cut. With `ms` of `0`
 * it only maps the errors and tells the end.
 */
export class UnreadGuard extends GuardedStream {
  private readonly _ms: number;
  private readonly _unreadError: () => unknown;

  /** Takes the source, the limit and the error it fails with. */
  constructor(source: ReadableStream<Uint8Array>, options: UnreadGuardOptions) {
    super(source, options);
    this._ms = options.ms;
    this._unreadError = options.unreadError;
    this._wait();
  }

  /** The reader asks for bytes: it waits for the storage, which is not timed here. */
  protected beforeRead(): void {
    this.disarm();
  }

  /** The reader has its bytes; its next read is waited for. */
  protected afterChunk(): void {
    this._wait();
  }

  /** Every byte was read. */
  protected afterEnd(): void {
    this.stop();
  }

  /** Waits for the next read of the reader; an unread body never keeps the process alive. */
  private _wait(): void {
    if (this._ms > 0) {
      this.arm(
        this._ms,
        () => {
          this.fail(this._unreadError());
        },
        true,
      );
    }
  }
}
