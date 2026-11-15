import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, test as vitestTest } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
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

  /** `test`, skipped for a gap of the target. */
  const run = (title: string, body: () => Promise<void>, timeoutMs?: number): void => {
    const id = /^\[\d+\.([\d.]+)\]/.exec(title)?.[1];
    const gap = id === undefined ? undefined : target.gaps?.[id];
    (gap === undefined ? vitestTest : vitestTest.skip)(title, body, timeoutMs);
  };
  const test = Object.assign(run, {
    skipIf:
      (condition: boolean) =>
      (title: string, body: () => Promise<void>, timeoutMs?: number): void => {
        (condition ? vitestTest.skip : run)(title, body, timeoutMs);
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
    test(`[${n}.1.1] writes bytes and reads them back`, async () => {
      const bytes = new Uint8Array([0, 1, 2, 250, 255]);
      const written = await bucket.put('bytes.bin', bytes);
      assert.equal(written.key, 'bytes.bin');
      assert.notEqual(written.etag, '');
      testMatch.same(await bucket.read('bytes.bin'), bytes);
    });

    test(`[${n}.1.2] keeps the media type, the headers and the metadata`, async () => {
      await bucket.put('docs/report.txt', 'çok güzel', {
        contentType: 'text/plain; charset=utf-8',
        contentDisposition: 'attachment; filename="report.txt"',
        cacheControl: 'max-age=60',
        metadata: { owner_id: 'u-42', kind: 'report' },
      });
      const info = await bucket.stat('docs/report.txt');
      testMatch.like(info, {
        key: 'docs/report.txt',
        size: Buffer.byteLength('çok güzel'),
        contentType: 'text/plain; charset=utf-8',
        contentDisposition: 'attachment; filename="report.txt"',
        cacheControl: 'max-age=60',
        metadata: { owner_id: 'u-42', kind: 'report' },
      });
      assert.ok(info.lastModified instanceof Date);
      assert.equal(text(await bucket.read('docs/report.txt')), 'çok güzel');
    });

    test(`[${n}.1.3] writes a stream, and a type defaults to octet-stream`, async () => {
      const chunks = ['part one, ', 'part two, ', 'part three'];
      await bucket.put('stream.txt', Readable.from(chunks.map((c) => Buffer.from(c))));
      assert.equal(text(await bucket.read('stream.txt')), chunks.join(''));
      assert.equal((await bucket.stat('stream.txt')).contentType, 'application/octet-stream');
    });

    test(`[${n}.1.4] reads a range; the size is the whole object's`, async () => {
      await bucket.put('range.txt', '0123456789');
      const part = await bucket.get('range.txt', { range: { start: 2, end: 4 } });
      assert.equal(text(await buffer(part.body)), '234');
      assert.equal(part.info.size, 10);
      const rest = await bucket.get('range.txt', { range: { start: 7 } });
      assert.equal(text(await buffer(rest.body)), '789');
    });

    test(`[${n}.1.5] tells whether an object exists`, async () => {
      assert.equal(await bucket.exists('bytes.bin'), true);
      assert.equal(await bucket.exists('missing.bin'), false);
    });

    test(`[${n}.1.6] copies an object with its media type and metadata`, async () => {
      const copied = await bucket.copy('docs/report.txt', 'docs/copy.txt');
      assert.equal(copied.key, 'docs/copy.txt');
      testMatch.like(await bucket.stat('docs/copy.txt'), {
        contentType: 'text/plain; charset=utf-8',
        metadata: { owner_id: 'u-42', kind: 'report' },
      });
      assert.equal(text(await bucket.read('docs/copy.txt')), 'çok güzel');
    });

    test(`[${n}.1.7] deletes an object; a missing one is not an error`, async () => {
      await bucket.put('gone.txt', 'x');
      await bucket.delete('gone.txt');
      assert.equal(await bucket.exists('gone.txt'), false);
      await assert.doesNotReject(bucket.delete('gone.txt'));
    });

    test(`[${n}.1.8] deletes several objects at once`, async () => {
      await bucket.put('many/1.txt', '1');
      await bucket.put('many/2.txt', '2');
      await bucket.deleteMany(['many/1.txt', 'many/2.txt', 'many/3.txt']);
      testMatch.same((await bucket.list({ prefix: 'many/' })).items, []);
    });
  });

  describe(`[${n}.2] list`, () => {
    beforeAll(async () => {
      for (const key of ['list/c.txt', 'list/a.txt', 'list/b/2.txt', 'list/b/1.txt']) {
        await bucket.put(key, key);
      }
    });

    test(`[${n}.2.1] lists by prefix in key order, without the prefix of the connection`, async () => {
      const page = await bucket.list({ prefix: 'list/' });
      testMatch.same(
        page.items.map((i) => i.key),
        ['list/a.txt', 'list/b/1.txt', 'list/b/2.txt', 'list/c.txt'],
      );
      testMatch.like(page.items[0], { size: 'list/a.txt'.length });
      testMatch.same(page.prefixes, []);
      assert.equal(page.cursor, undefined);
    });

    test(`[${n}.2.2] groups keys under a delimiter`, async () => {
      const page = await bucket.list({ prefix: 'list/', delimiter: '/' });
      testMatch.same(
        page.items.map((i) => i.key),
        ['list/a.txt', 'list/c.txt'],
      );
      testMatch.same(page.prefixes, ['list/b/']);
    });

    test(`[${n}.2.3] pages with a limit and a cursor, every key once`, async () => {
      const keys: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await bucket.list({
          prefix: 'list/',
          limit: 3,
          ...(cursor === undefined ? {} : { cursor }),
        });
        assert.ok(page.items.length <= 3);
        keys.push(...page.items.map((i) => i.key));
        cursor = page.cursor;
        pages += 1;
      } while (cursor !== undefined && pages < 10);
      testMatch.same(keys, ['list/a.txt', 'list/b/1.txt', 'list/b/2.txt', 'list/c.txt']);
      assert.equal(pages, 2);
    });
  });

  describe(`[${n}.3] errors`, () => {
    test(`[${n}.3.1] a missing object is BucketObjectNotFoundError with the bucket, op and key`, async () => {
      const error = await bucket.get('missing.bin').then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof BucketObjectNotFoundError);
      testMatch.like(error.params, {
        bucket: bucket.name,
        op: 'get',
        key: 'missing.bin',
      });
      await assert.rejects(bucket.read('missing.bin'), BucketObjectNotFoundError);
      await assert.rejects(bucket.stat('missing.bin'), BucketObjectNotFoundError);
    });

    test(`[${n}.3.2] canOverwrite: false refuses an existing key`, async () => {
      await bucket.put('once.txt', 'first', { canOverwrite: false });
      await assert.rejects(
        bucket.put('once.txt', 'second', { canOverwrite: false }),
        BucketConflictError,
      );
      assert.equal(text(await bucket.read('once.txt')), 'first');
    });

    test(`[${n}.3.3] a copy to an existing key with canOverwrite: false, or of a missing key, fails`, async () => {
      await assert.rejects(
        bucket.copy('bytes.bin', 'once.txt', { canOverwrite: false }),
        BucketConflictError,
      );
      await assert.rejects(bucket.copy('missing.bin', 'other.bin'), BucketObjectNotFoundError);
    });

    test(`[${n}.3.4] a range after the end is BucketRangeError`, async () => {
      await assert.rejects(bucket.get('range.txt', { range: { start: 50 } }), BucketRangeError);
    });

    test(`[${n}.3.5] a wrong key is BucketInputError naming the field`, async () => {
      for (const key of ['', '/a', 'a/', 'a//b', 'a/../b', 'a\\b', 'a\nb']) {
        const error = await bucket.put(key, 'x').then(
          () => undefined,
          (e: unknown) => e,
        );
        assert.ok(error instanceof BucketInputError, key);
        assert.equal(error.params['field'], 'key');
      }
      await assert.rejects(
        bucket.put('ok.txt', 'x', { metadata: { 'Bad-Name': 'x' } }),
        BucketInputError,
      );
    });

    test(`[${n}.3.6] a stream that fails before it is read never ends the process; put rejects`, async () => {
      const missing = createReadStream(
        join(tmpdir(), `leyyo-bucket-missing-${String(Date.now())}`),
      );
      await assert.rejects(bucket.put('missing.txt', missing));
      const refused = Readable.from([Buffer.from('x')]);
      await assert.rejects(bucket.put('a//b', refused), BucketInputError);
      assert.equal(refused.destroyed, true);
    });
  });

  describe(`[${n}.4] links`, () => {
    const fetchLink = target.fetchLink;

    test.skipIf(fetchLink === undefined)(`[${n}.4.1] a get link reads the object`, async () => {
      if (fetchLink === undefined) {
        return;
      }
      const url = await bucket.signUrl('bytes.bin', { expiresInSeconds: 60 });
      const answer = await fetchLink(url, { method: 'GET' });
      assert.equal(answer.status, 200);
      testMatch.same(
        new Uint8Array(await answer.arrayBuffer()),
        new Uint8Array([0, 1, 2, 250, 255]),
      );
    });

    test.skipIf(fetchLink === undefined)(`[${n}.4.2] a put link writes the object`, async () => {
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
      assert.ok(answer.status < 300);
      assert.equal(text(await bucket.read('uploaded.txt')), 'from a link');
    });
  });

  describe(`[${n}.5] connection`, () => {
    test(`[${n}.5.1] answers the ping and gives the native client while open`, async () => {
      await assert.doesNotReject(bucket.ping());
      assert.equal(bucket.isConnected, true);
      assert.notEqual(bucket.native, undefined);
    });

    test(`[${n}.5.2] a closed bucket does nothing and has no native client`, async () => {
      const other = target.attach(`suite-${suffix}-closed`, `leyyo-suite/${suffix}`);
      await other.connect();
      await other.close();
      assert.equal(other.isConnected, false);
      await assert.rejects(other.put('closed.txt', 'x'), BucketUnavailableError);
      await assert.rejects(other.ping(), BucketUnavailableError);
      assert.throws(() => other.native, DeveloperError);
    });
  });
}
