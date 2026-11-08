import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  BucketConflictError,
  BucketInputError,
  BucketObjectNotFoundError,
  BucketRangeError,
  BucketUnavailableError,
  type BucketBase,
} from '@leyyo/bucket';

/** What a link test sends: `fetch`, or a function that answers the link another way. */
export type BucketSuiteFetch = (
  url: string,
  init: { method: 'GET' | 'PUT'; body?: Uint8Array; headers?: Record<string, string> },
) => Promise<{ status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/** What the suite runs on. */
export interface BucketSuiteTarget {
  /**
   * Creates an attached, unopened bucket working under `prefix` (`.bucket({ name, prefix })`), so
   * a shared bucket is fine; the name is unique per call.
   */
  readonly attach: (name: string, prefix: string) => BucketBase;
  /** Sends a signed link; the link tests are skipped without it. */
  readonly fetchLink?: BucketSuiteFetch;
  /**
   * Tests the storage cannot pass, by their id within the file (`'1.3'` for `[2.1.3]`), with the
   * reason; for storages that differ in a way the driver cannot change. They are skipped.
   */
  readonly gaps?: Readonly<Record<string, string>>;
}

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/**
 * The behaviour every bucket driver must have: `bucketSuite(2, { attach, fetchLink })`. The suite
 * opens the bucket, works under a prefix of its own, deletes what it wrote and closes the bucket
 * at the end.
 */
export function bucketSuite(file: number, target: BucketSuiteTarget): void {
  const n = String(file);
  const suffix = `${String(process.pid)}-${String(Date.now())}`;
  let bucket: BucketBase;

  /** `it`, skipped for a gap of the target. */
  const test = (title: string, body: () => Promise<void>, timeoutMs?: number): void => {
    const id = /^\[\d+\.([\d.]+)\]/.exec(title)?.[1];
    const gap = id === undefined ? undefined : target.gaps?.[id];
    (gap === undefined ? vitestIt : vitestIt.skip)(title, body, timeoutMs);
  };
  const it = Object.assign(test, {
    skipIf:
      (condition: boolean) =>
      (title: string, body: () => Promise<void>, timeoutMs?: number): void => {
        (condition ? vitestIt.skip : test)(title, body, timeoutMs);
      },
  });

  beforeAll(async () => {
    bucket = target.attach(`suite-${suffix}`, `leyyo-suite/${suffix}`);
    await bucket.connect();
  });

  afterAll(async () => {
    if (!bucket.isConnected) {
      return;
    }
    let cursor: string | undefined;
    do {
      const page = await bucket.list(cursor === undefined ? {} : { cursor });
      await bucket.deleteMany(page.items.map((i) => i.key));
      cursor = page.cursor;
    } while (cursor !== undefined);
    await bucket.close();
  });

  describe(`[${n}.1] objects`, () => {
    it(`[${n}.1.1] writes bytes and reads them back`, async () => {
      const bytes = new Uint8Array([0, 1, 2, 250, 255]);
      const written = await bucket.put('bytes.bin', bytes);
      expect(written.key).toBe('bytes.bin');
      expect(written.etag).not.toBe('');
      expect(await bucket.read('bytes.bin')).toEqual(bytes);
    });

    it(`[${n}.1.2] keeps the media type, the headers and the metadata`, async () => {
      await bucket.put('docs/report.txt', 'çok güzel', {
        contentType: 'text/plain; charset=utf-8',
        contentDisposition: 'attachment; filename="report.txt"',
        cacheControl: 'max-age=60',
        metadata: { owner_id: 'u-42', kind: 'report' },
      });
      const info = await bucket.stat('docs/report.txt');
      expect(info).toMatchObject({
        key: 'docs/report.txt',
        size: Buffer.byteLength('çok güzel'),
        contentType: 'text/plain; charset=utf-8',
        contentDisposition: 'attachment; filename="report.txt"',
        cacheControl: 'max-age=60',
        metadata: { owner_id: 'u-42', kind: 'report' },
      });
      expect(info.lastModified).toBeInstanceOf(Date);
      expect(text(await bucket.read('docs/report.txt'))).toBe('çok güzel');
    });

    it(`[${n}.1.3] writes a stream, and a type defaults to octet-stream`, async () => {
      const chunks = ['part one, ', 'part two, ', 'part three'];
      await bucket.put('stream.txt', Readable.from(chunks.map((c) => Buffer.from(c))));
      expect(text(await bucket.read('stream.txt'))).toBe(chunks.join(''));
      expect((await bucket.stat('stream.txt')).contentType).toBe('application/octet-stream');
    });

    it(`[${n}.1.4] reads a range; the size is the whole object's`, async () => {
      await bucket.put('range.txt', '0123456789');
      const part = await bucket.get('range.txt', { range: { start: 2, end: 4 } });
      expect(text(await buffer(part.body))).toBe('234');
      expect(part.info.size).toBe(10);
      const rest = await bucket.get('range.txt', { range: { start: 7 } });
      expect(text(await buffer(rest.body))).toBe('789');
    });

    it(`[${n}.1.5] tells whether an object exists`, async () => {
      expect(await bucket.exists('bytes.bin')).toBe(true);
      expect(await bucket.exists('missing.bin')).toBe(false);
    });

    it(`[${n}.1.6] copies an object with its media type and metadata`, async () => {
      const copied = await bucket.copy('docs/report.txt', 'docs/copy.txt');
      expect(copied.key).toBe('docs/copy.txt');
      expect(await bucket.stat('docs/copy.txt')).toMatchObject({
        contentType: 'text/plain; charset=utf-8',
        metadata: { owner_id: 'u-42', kind: 'report' },
      });
      expect(text(await bucket.read('docs/copy.txt'))).toBe('çok güzel');
    });

    it(`[${n}.1.7] deletes an object; a missing one is not an error`, async () => {
      await bucket.put('gone.txt', 'x');
      await bucket.delete('gone.txt');
      expect(await bucket.exists('gone.txt')).toBe(false);
      await expect(bucket.delete('gone.txt')).resolves.toBeUndefined();
    });

    it(`[${n}.1.8] deletes several objects at once`, async () => {
      await bucket.put('many/1.txt', '1');
      await bucket.put('many/2.txt', '2');
      await bucket.deleteMany(['many/1.txt', 'many/2.txt', 'many/3.txt']);
      expect((await bucket.list({ prefix: 'many/' })).items).toEqual([]);
    });
  });

  describe(`[${n}.2] list`, () => {
    beforeAll(async () => {
      for (const key of ['list/c.txt', 'list/a.txt', 'list/b/2.txt', 'list/b/1.txt']) {
        await bucket.put(key, key);
      }
    });

    it(`[${n}.2.1] lists by prefix in key order, without the prefix of the connection`, async () => {
      const page = await bucket.list({ prefix: 'list/' });
      expect(page.items.map((i) => i.key)).toEqual([
        'list/a.txt',
        'list/b/1.txt',
        'list/b/2.txt',
        'list/c.txt',
      ]);
      expect(page.items[0]).toMatchObject({ size: 'list/a.txt'.length });
      expect(page.prefixes).toEqual([]);
      expect(page.cursor).toBeUndefined();
    });

    it(`[${n}.2.2] groups keys under a delimiter`, async () => {
      const page = await bucket.list({ prefix: 'list/', delimiter: '/' });
      expect(page.items.map((i) => i.key)).toEqual(['list/a.txt', 'list/c.txt']);
      expect(page.prefixes).toEqual(['list/b/']);
    });

    it(`[${n}.2.3] pages with a limit and a cursor, every key once`, async () => {
      const keys: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await bucket.list({
          prefix: 'list/',
          limit: 3,
          ...(cursor === undefined ? {} : { cursor }),
        });
        expect(page.items.length).toBeLessThanOrEqual(3);
        keys.push(...page.items.map((i) => i.key));
        cursor = page.cursor;
        pages += 1;
      } while (cursor !== undefined && pages < 10);
      expect(keys).toEqual(['list/a.txt', 'list/b/1.txt', 'list/b/2.txt', 'list/c.txt']);
      expect(pages).toBe(2);
    });
  });

  describe(`[${n}.3] errors`, () => {
    it(`[${n}.3.1] a missing object is BucketObjectNotFoundError with the bucket, op and key`, async () => {
      const error = await bucket.get('missing.bin').then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(BucketObjectNotFoundError);
      expect((error as BucketObjectNotFoundError).params).toMatchObject({
        bucket: bucket.name,
        op: 'get',
        key: 'missing.bin',
      });
      await expect(bucket.read('missing.bin')).rejects.toThrow(BucketObjectNotFoundError);
      await expect(bucket.stat('missing.bin')).rejects.toThrow(BucketObjectNotFoundError);
    });

    it(`[${n}.3.2] canOverwrite: false refuses an existing key`, async () => {
      await bucket.put('once.txt', 'first', { canOverwrite: false });
      await expect(bucket.put('once.txt', 'second', { canOverwrite: false })).rejects.toThrow(
        BucketConflictError,
      );
      expect(text(await bucket.read('once.txt'))).toBe('first');
    });

    it(`[${n}.3.3] a copy to an existing key with canOverwrite: false, or of a missing key, fails`, async () => {
      await expect(bucket.copy('bytes.bin', 'once.txt', { canOverwrite: false })).rejects.toThrow(
        BucketConflictError,
      );
      await expect(bucket.copy('missing.bin', 'other.bin')).rejects.toThrow(
        BucketObjectNotFoundError,
      );
    });

    it(`[${n}.3.4] a range after the end is BucketRangeError`, async () => {
      await expect(bucket.get('range.txt', { range: { start: 50 } })).rejects.toThrow(
        BucketRangeError,
      );
    });

    it(`[${n}.3.5] a wrong key is BucketInputError naming the field`, async () => {
      for (const key of ['', '/a', 'a/', 'a//b', 'a/../b', 'a\\b', 'a\nb']) {
        const error = await bucket.put(key, 'x').then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error, key).toBeInstanceOf(BucketInputError);
        expect((error as BucketInputError).params['field']).toBe('key');
      }
      await expect(bucket.put('ok.txt', 'x', { metadata: { 'Bad-Name': 'x' } })).rejects.toThrow(
        BucketInputError,
      );
    });
  });

  describe(`[${n}.4] links`, () => {
    const fetchLink = target.fetchLink;

    it.skipIf(fetchLink === undefined)(`[${n}.4.1] a get link reads the object`, async () => {
      if (fetchLink === undefined) {
        return;
      }
      const url = await bucket.signUrl('bytes.bin', { expiresInSeconds: 60 });
      const answer = await fetchLink(url, { method: 'GET' });
      expect(answer.status).toBe(200);
      expect(new Uint8Array(await answer.arrayBuffer())).toEqual(
        new Uint8Array([0, 1, 2, 250, 255]),
      );
    });

    it.skipIf(fetchLink === undefined)(`[${n}.4.2] a put link writes the object`, async () => {
      if (fetchLink === undefined) {
        return;
      }
      const url = await bucket.signUrl('uploaded.txt', {
        method: 'put',
        contentType: 'text/plain',
      });
      const answer = await fetchLink(url, {
        method: 'PUT',
        body: new TextEncoder().encode('from a link'),
        headers: { 'content-type': 'text/plain' },
      });
      expect(answer.status).toBeLessThan(300);
      expect(text(await bucket.read('uploaded.txt'))).toBe('from a link');
    });
  });

  describe(`[${n}.5] connection`, () => {
    it(`[${n}.5.1] answers the ping and gives the native client while open`, async () => {
      await expect(bucket.ping()).resolves.toBeUndefined();
      expect(bucket.isConnected).toBe(true);
      expect(bucket.native).toBeDefined();
    });

    it(`[${n}.5.2] a closed bucket does nothing and has no native client`, async () => {
      const other = target.attach(`suite-${suffix}-closed`, `leyyo-suite/${suffix}`);
      await other.connect();
      await other.close();
      expect(other.isConnected).toBe(false);
      await expect(other.put('closed.txt', 'x')).rejects.toThrow(BucketUnavailableError);
      await expect(other.ping()).rejects.toThrow(BucketUnavailableError);
      expect(() => other.native).toThrow(DeveloperError);
    });
  });
}
