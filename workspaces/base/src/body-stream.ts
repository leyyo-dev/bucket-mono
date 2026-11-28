import { Readable } from 'node:stream';

/** A stream body of `put`: a web stream, an async iterable of bytes or a Node.js `Readable`. */
export type BodyStreamSource = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Readable;

/**
 * A stream body of `put` as the web stream a driver writes, read one chunk for each read of the
 * driver. Text chunks (a Node.js stream with an encoding) become UTF-8 bytes; any other chunk fails
 * the stream with the error of `wrongChunk`. `abort` closes the source whatever the driver did with
 * the stream, so a file or a socket behind it never stays open after a failed write.
 */
export class BodyStream {
  /** The bytes of the body. */
  readonly stream: ReadableStream<Uint8Array>;
  private readonly _next: () => Promise<IteratorResult<unknown>>;
  private readonly _close: () => void;
  private _isClosed = false;

  /** Takes the body and the error a chunk that is not bytes fails with. */
  constructor(source: BodyStreamSource, wrongChunk: () => unknown) {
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
          const result = await this._next();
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
            this.abort();
            throw wrongChunk();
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

  /** Closes the source; nothing when it ended or was closed before. */
  abort(): void {
    if (this._isClosed) {
      return;
    }
    this._isClosed = true;
    this._close();
  }
}
