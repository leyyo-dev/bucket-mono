import { Readable } from 'node:stream';
import { BucketReportedError } from './bucket-reported.error.ts';
import { BucketStorageError } from './bucket-storage.error.ts';

/** A stream body of `put`: a web stream, an async iterable of bytes or a Node.js `Readable`. */
export type BodyStreamSource = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Readable;

/**
 * A stream body of `put` as the web stream a driver writes, read one chunk for each read of the
 * driver. Text chunks (a Node.js stream with an encoding) become UTF-8 bytes; any other chunk fails
 * the stream with the error of `wrongChunk`, and an error of the source with the error `failed`
 * makes of it: `failure` keeps it, so the put tells it from an error of the storage. `abort` closes the source whatever the driver did with
 * the stream, so a file or a socket behind it never stays open after a failed write; a driver that
 * still reads gets an error, never the end of the body.
 */
export class BodyStream {
  /** The bytes of the body. */
  readonly stream: ReadableStream<Uint8Array>;
  private readonly _next: () => Promise<IteratorResult<unknown>>;
  private readonly _close: () => void;
  private _isClosed = false;
  private _failure: Error | undefined;

  /**
   * Takes the body, the error a chunk that is not bytes fails with and the one an error of the
   * source becomes.
   */
  constructor(source: BodyStreamSource, wrongChunk: () => Error, failed: (e: unknown) => Error) {
    if (source instanceof Readable) {
      const iterator = source[Symbol.asyncIterator]();
      this._next = () => iterator.next();
      this._close = () => {
        source.destroy();
      };
    } else if (BodyStream.isWeb(source)) {
      const reader = source.getReader();
      this._next = () => reader.read() as Promise<IteratorResult<unknown>>;
      this._close = () => {
        reader.cancel().catch(() => undefined);
      };
    } else {
      const iterator = source[Symbol.asyncIterator]();
      this._next = () => iterator.next();
      this._close = () => {
        iterator.return?.().catch(() => undefined);
      };
    }
    const encoder = new TextEncoder();
    this.stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          let result: IteratorResult<unknown>;
          try {
            result = await this._next();
          } catch (e) {
            if (this._isClosed) {
              throw e;
            }
            throw this._fail(failed(e));
          }
          if (this._isClosed) {
            // Closed by `abort`, which ends the source: never the end of the body, or the driver
            // would store the part it got as the whole object.
            throw new BucketReportedError(BucketStorageError, 'The body was closed before its end');
          }
          if (result.done === true) {
            this._isClosed = true;
            controller.close();
            return;
          }
          const chunk: unknown = result.value;
          if (chunk instanceof Uint8Array) {
            controller.enqueue(chunk);
          } else if (typeof chunk === 'string') {
            controller.enqueue(encoder.encode(chunk));
          } else {
            throw this._fail(wrongChunk());
          }
        },
        cancel: () => {
          this.abort();
        },
      },
      { highWaterMark: 0 },
    );
  }

  /** Whether `body` is a web stream (any implementation that has `getReader`). */
  static isWeb(body: unknown): body is ReadableStream<Uint8Array> {
    return (
      typeof body === 'object' &&
      body !== null &&
      typeof (body as { getReader?: unknown }).getReader === 'function'
    );
  }

  /** Whether `body` can be read as a stream of `put`. */
  static isSource(body: unknown): body is BodyStreamSource {
    return (
      BodyStream.isWeb(body) ||
      (typeof body === 'object' && body !== null && Symbol.asyncIterator in body)
    );
  }

  /** What the stream failed with: an error of its source or a wrong chunk; `undefined` without. */
  get failure(): Error | undefined {
    return this._failure;
  }

  /** Keeps the failure of the stream and closes the source. */
  private _fail(e: Error): Error {
    this._failure = e;
    this.abort();
    return e;
  }

  /** Closes the source; nothing when it ended or was closed before. */
  abort(): void {
    if (this._isClosed) {
      return;
    }
    this._isClosed = true;
    this._close();
  }
}
