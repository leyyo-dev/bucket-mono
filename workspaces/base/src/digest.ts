import { createHash, type Hash } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';

/** The bytes hashed in one go on the event loop: about 0.7 ms of MD5, so no other work waits longer. */
const SLICE_BYTES = 512 * 1024;
/** The hex characters of a tag: 128 bits, the length of an MD5 in hex. */
const TAG_LENGTH = 32;

/**
 * The hashes of the drivers, kept off the event loop: a hash of some MiB in one synchronous call
 * holds every other request of the process for its whole time (an MD5 of 8 MiB about 12 ms).
 */
export interface BucketDigest {
  /**
   * The tag of bytes for a driver that names what it stores itself (the part of a multipart
   * upload): the first 32 hex characters of their SHA-256, hashed on the thread pool
   * (`crypto.subtle`). The bytes are read (copied) before the call returns, never after it.
   */
  tagOf(bytes: Uint8Array): Promise<string>;
  /**
   * The MD5 of bytes, for a storage or a contract that asks for this hash (`Content-MD5`, the
   * entity tag of a plain object as S3 gives it). Node.js has no MD5 on the thread pool, so it is
   * hashed here with `update`.
   */
  md5Of(bytes: Uint8Array): Promise<Buffer>;
  /**
   * Adds bytes to a hash in slices of 512 KiB with a turn of the event loop between them, so
   * timers, sockets and other requests run in between; bytes of one slice or less are added at
   * once, without a turn. The bytes must stay as they are until the promise settles.
   */
  update(hash: Hash, bytes: Uint8Array): Promise<void>;
}

class BucketDigestImpl implements BucketDigest {
  async tagOf(bytes: Uint8Array): Promise<string> {
    if (bytes.buffer instanceof SharedArrayBuffer) {
      // Web Crypto refuses shared memory; the same hash, in slices on the event loop.
      const hash = createHash('sha256');
      await this.update(hash, bytes);
      return hash.digest('hex').slice(0, TAG_LENGTH);
    }
    const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
    return Buffer.from(digest, 0, TAG_LENGTH / 2).toString('hex');
  }

  async md5Of(bytes: Uint8Array): Promise<Buffer> {
    const hash = createHash('md5');
    await this.update(hash, bytes);
    return hash.digest();
  }

  async update(hash: Hash, bytes: Uint8Array): Promise<void> {
    for (let start = 0; start < bytes.byteLength; start += SLICE_BYTES) {
      if (start > 0) {
        await turn();
      }
      hash.update(bytes.subarray(start, start + SLICE_BYTES));
    }
  }
}

/** The hashes of the drivers, kept off the event loop. */
export const bucketDigest: BucketDigest = new BucketDigestImpl();
