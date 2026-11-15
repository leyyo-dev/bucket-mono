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
