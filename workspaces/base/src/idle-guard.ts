import { Transform, type TransformCallback } from 'node:stream';

/**
 * Which side a guard waits for: `read` times the storage while a download waits for its bytes (a
 * full buffer, a slow reader, stops the timer); `write` times the storage while it pauses an
 * upload (takes no bytes), and after the last byte until the upload is done.
 */
export type IdleGuardMode = 'read' | 'write';

/**
 * A stream between a storage and its other side that passes the bytes as they are and calls
 * `onIdle` when the storage does nothing for `ms`: only while the storage is waited for, never
 * while the caller is slow, so a large or slow transfer is never cut, only a stalled one.
 */
export class IdleGuard extends Transform {
  private readonly _ms: number;
  private readonly _mode: IdleGuardMode;
  private readonly _onIdle: () => void;
  private _timer: NodeJS.Timeout | undefined;
  private _isEnded = false;
  private _isStopped = false;

  /** Takes the limit in milliseconds (above 0), the side it times and what it does when hit. */
  constructor(ms: number, mode: IdleGuardMode, onIdle: () => void) {
    super();
    this._ms = ms;
    this._mode = mode;
    this._onIdle = onIdle;
    if (mode === 'write') {
      // The storage pauses the upload while it takes no bytes (its stream's backpressure).
      this.on('pause', () => {
        // Each pause is a new wait: a storage that keeps taking bytes slowly is never cut.
        if (!this._isEnded) {
          this._disarm();
        }
        this._arm();
      });
      this.on('resume', () => {
        // The event comes a tick late: a pause in between still holds.
        if (!this._isEnded && this.readableFlowing === true) {
          this._disarm();
        }
      });
      this.on('end', () => {
        // The storage has every byte; its answer to the upload is waited for from now on.
        this._isEnded = true;
        this._disarm();
        this._arm();
      });
    }
  }

  /** Stops timing: the transfer is done or failed. */
  stop(): void {
    this._isStopped = true;
    this._disarm();
  }

  /** Asks for the next bytes; a download starts its wait for the storage here. */
  override _read(size: number): void {
    // Asked for bytes while its buffer is not full: the download waits for the storage.
    if (this._mode === 'read') {
      this._arm();
    }
    super._read(size);
  }

  /** Passes a chunk on; a download's wait ends with it. */
  override _transform(
    chunk: unknown,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    // Bytes of the storage end its wait.
    if (this._mode === 'read') {
      this._disarm();
    }
    callback(null, chunk);
  }

  /** Ends the stream; a download that got every byte stops timing. */
  override _flush(callback: TransformCallback): void {
    // The storage sent every byte of a download.
    if (this._mode === 'read') {
      this.stop();
    }
    callback();
  }

  /** Stops timing on an error or a closed download; an upload waits on for its answer. */
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    // An upload that passed every byte closes this stream; the wait for the storage's answer goes
    // on until `stop`.
    if (error !== null || this._mode === 'read' || !this._isEnded) {
      this.stop();
    }
    callback(error);
  }

  /** Starts the timer when it does not run. */
  private _arm(): void {
    if (this._timer === undefined && !this._isStopped && !this.destroyed) {
      this._timer = setTimeout(() => {
        this._timer = undefined;
        this._onIdle();
      }, this._ms);
    }
  }

  /** Stops the timer. */
  private _disarm(): void {
    if (this._timer !== undefined) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
  }
}

/**
 * A stream between a download and its reader that passes the bytes as they are and fails with the
 * error of `errorOf` when bytes wait for the reader and it takes none for `ms`: a body nobody reads
 * (or stops reading) gives back what holds it open. A reader that keeps taking bytes, however
 * slowly, and a reader that waits for the storage are never cut.
 */
export class UnreadGuard extends Transform {
  private readonly _ms: number;
  private readonly _errorOf: () => Error;
  private _timer: NodeJS.Timeout | undefined;
  private _readAt = Date.now();

  /** Takes the limit in milliseconds (above 0) and the error it fails with. */
  constructor(ms: number, errorOf: () => Error) {
    super();
    this._ms = ms;
    this._errorOf = errorOf;
  }

  /** The reader asks for bytes: its wait starts again. */
  override _read(size: number): void {
    this._readAt = Date.now();
    super._read(size);
  }

  /** Passes a chunk on; bytes now wait for the reader. */
  override _transform(
    chunk: unknown,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this._arm(this._ms);
    callback(null, chunk);
  }

  /** Stops timing. */
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearTimeout(this._timer);
    this._timer = undefined;
    callback(error);
  }

  /** Starts the timer when it does not run. */
  private _arm(ms: number): void {
    if (this._timer !== undefined || this.destroyed) {
      return;
    }
    this._timer = setTimeout(() => {
      this._timer = undefined;
      this._check();
    }, ms);
    // An unread body never keeps the process alive by itself.
    this._timer.unref();
  }

  /** Fails when bytes wait and the reader took none for the limit; looks again later otherwise. */
  private _check(): void {
    if (this.destroyed || (this.readableLength === 0 && this.writableLength === 0)) {
      // Nothing waits for the reader (it waits for the storage, or has read all): the next chunk
      // starts the timer again.
      return;
    }
    const idleMs = Date.now() - this._readAt;
    if (idleMs >= this._ms) {
      this.destroy(this._errorOf());
      return;
    }
    this._arm(this._ms - idleMs);
  }
}
