import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, test as vitestTest } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { BaseError, DeveloperError } from '@leyyo/core';
import {
  BucketConflictError,
  BucketInputError,
  BucketObjectNotFoundError,
  BucketRangeError,
  BucketUnavailableError,
  type BucketBase,
} from '@leyyo/bucket';

/**
 * What a link test sends: `fetch`, or a function that answers the link another way.
 * `contentLengthBytes` is the size the link was signed with, for a storage whose uploader sends it
 * in a header of its own (GCS: `x-goog-content-length-range`); `fetch` ignores it.
 */
export type BucketSuiteFetch = (
  url: string,
  init: {
    method: 'GET' | 'PUT';
    body?: Uint8Array;
    headers?: Record<string, string>;
    contentLengthBytes?: number;
  },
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
   * Tests the storage cannot pass, by their id (`'bucket-t47'`), with the reason; for storages that differ in a way the driver cannot change. They are skipped.
   * A key that names no test of the suite is refused when the suite is collected
   * (`DeveloperError` `leyyo.bucket.unknown-gap`), so a mistyped or outdated gap never goes unseen.
   */
  readonly gaps?: Readonly<Record<string, string>>;
}

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/**
 * The behaviour every bucket driver must have: `bucketSuite(2, { attach, fetchLink })`. The suite
 * opens the bucket, works under a prefix of its own, deletes what it wrote and closes the bucket
 * at the end.
 * @throws {DeveloperError} `leyyo.bucket.unknown-gap` when a gap names no test of the suite.
 */
export function bucketSuite(_file: number, target: BucketSuiteTarget): void {
  const suffix = `${String(process.pid)}-${String(Date.now())}`;
  let bucket: BucketBase;

  // The ids of the suite's tests, to refuse a gap that names none of them.
  const ids = new Set<string>();
  /** The id of a test from its title (`[bucket-t47] ...`), recorded. */
  const idOf = (title: string): string | undefined => {
    const id = /^\[([a-z]+-t\d+)\]/.exec(title)?.[1];
    if (id !== undefined) {
      ids.add(id);
    }
    return id;
  };
  /** `test`, skipped for a gap of the target. */
  const run = (title: string, body: () => Promise<void>, timeoutMs?: number): void => {
    const id = idOf(title);
    const gap = id === undefined ? undefined : target.gaps?.[id];
    (gap === undefined ? vitestTest : vitestTest.skip)(title, body, timeoutMs);
  };
  const test = Object.assign(run, {
    skipIf:
      (condition: boolean) =>
      (title: string, body: () => Promise<void>, timeoutMs?: number): void => {
        if (condition) {
          idOf(title);
          vitestTest.skip(title, body, timeoutMs);
        } else {
          run(title, body, timeoutMs);
        }
      },
  });

  /** Whether create-only writes at the same moment had one winner; at least one without conditions. */
  const assertRace = (
    outcomes: readonly PromiseSettledResult<unknown>[],
    isAtomic: boolean,
  ): void => {
    const lost = outcomes.filter((o) => o.status === 'rejected');
    const won = outcomes.length - lost.length;
    assert.ok(isAtomic ? won === 1 : won > 0, `${String(won)} of them won`);
    assert.ok(lost.every((o) => o.reason instanceof BucketConflictError));
  };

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

  describe(`objects`, () => {
    test(`[bucket-t45] writes bytes and reads them back`, async () => {
      const bytes = new Uint8Array([0, 1, 2, 250, 255]);
      const written = await bucket.put('bytes.bin', bytes);
      assert.equal(written.key, 'bytes.bin');
      assert.notEqual(written.etag, '');
      testMatch.same(await bucket.read('bytes.bin'), bytes);
    });

    test(`[bucket-t46] keeps the media type, the headers and the metadata`, async () => {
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

    test(`[bucket-t47] writes a stream, and a type defaults to octet-stream`, async () => {
      const chunks = ['part one, ', 'part two, ', 'part three'];
      await bucket.put('stream.txt', Readable.from(chunks.map((c) => Buffer.from(c))));
      assert.equal(text(await bucket.read('stream.txt')), chunks.join(''));
      assert.equal((await bucket.stat('stream.txt')).contentType, 'application/octet-stream');
    });

    test(`[bucket-t48] reads a range; the size is the whole object's`, async () => {
      await bucket.put('range.txt', '0123456789');
      const part = await bucket.get('range.txt', { range: { start: 2, end: 4 } });
      assert.equal(text(await buffer(part.body)), '234');
      assert.equal(part.info.size, 10);
      const rest = await bucket.get('range.txt', { range: { start: 7 } });
      assert.equal(text(await buffer(rest.body)), '789');
    });

    test(`[bucket-t289] writes a web stream, an async iterable and a Node.js stream of text; a chunk that is no bytes is BucketInputError`, async () => {
      const encoder = new TextEncoder();
      const web = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('web '));
          controller.enqueue(encoder.encode('stream'));
          controller.close();
        },
      });
      await bucket.put('web.txt', web);
      assert.equal(text(await bucket.read('web.txt')), 'web stream');
      await bucket.put(
        'iterable.txt',
        (async function* () {
          // Each chunk comes later, as from a socket.
          yield await Promise.resolve(encoder.encode('async '));
          yield await Promise.resolve(encoder.encode('iterable'));
        })(),
      );
      assert.equal(text(await bucket.read('iterable.txt')), 'async iterable');
      const node = Readable.from([Buffer.from('çok '), Buffer.from('güzel')]);
      node.setEncoding('utf8');
      await bucket.put('node.txt', node);
      assert.equal(text(await bucket.read('node.txt')), 'çok güzel');
      const wrong = (async function* () {
        yield await Promise.resolve(encoder.encode('x'));
        yield await Promise.resolve(42 as unknown as Uint8Array);
      })();
      const error = await testTool.rejectionOf(bucket.put('wrong.txt', wrong));
      assert.ok(error instanceof BucketInputError);
      assert.equal(error.params['field'], 'body');
    });

    test(`[bucket-t290] a body is a web stream; nodeStream gives it as one Node.js stream`, async () => {
      await bucket.put('both.txt', '0123456789');
      const web = await bucket.get('both.txt');
      assert.ok(web.body instanceof ReadableStream);
      const chunks: Uint8Array[] = [];
      for await (const chunk of web.body) {
        chunks.push(chunk);
      }
      assert.equal(text(Buffer.concat(chunks)), '0123456789');
      const part = await bucket.get('both.txt', { range: { start: 3, end: 5 } });
      const node = part.nodeStream();
      assert.ok(node instanceof Readable);
      assert.equal(part.nodeStream(), node);
      assert.equal(text(await buffer(node)), '345');
      const left = await bucket.get('both.txt');
      await left.body.cancel();
      const destroyed = (await bucket.get('both.txt')).nodeStream();
      destroyed.destroy();
      assert.equal(text(await bucket.read('both.txt')), '0123456789');
    });

    test(`[bucket-t49] tells whether an object exists`, async () => {
      assert.equal(await bucket.exists('bytes.bin'), true);
      assert.equal(await bucket.exists('missing.bin'), false);
    });

    test(`[bucket-t50] copies an object with its media type and metadata`, async () => {
      const copied = await bucket.copy('docs/report.txt', 'docs/copy.txt');
      assert.equal(copied.key, 'docs/copy.txt');
      testMatch.like(await bucket.stat('docs/copy.txt'), {
        contentType: 'text/plain; charset=utf-8',
        metadata: { owner_id: 'u-42', kind: 'report' },
      });
      assert.equal(text(await bucket.read('docs/copy.txt')), 'çok güzel');
    });

    test(`[bucket-t51] deletes an object; a missing one is not an error`, async () => {
      await bucket.put('gone.txt', 'x');
      await bucket.delete('gone.txt');
      assert.equal(await bucket.exists('gone.txt'), false);
      await assert.doesNotReject(bucket.delete('gone.txt'));
    });

    test(`[bucket-t52] deletes several objects at once`, async () => {
      await bucket.put('many/1.txt', '1');
      await bucket.put('many/2.txt', '2');
      await bucket.deleteMany(['many/1.txt', 'many/2.txt', 'many/3.txt']);
      testMatch.same((await bucket.list({ prefix: 'many/' })).items, []);
    });
  });

  describe(`list`, () => {
    beforeAll(async () => {
      for (const key of ['list/c.txt', 'list/a.txt', 'list/b/2.txt', 'list/b/1.txt']) {
        await bucket.put(key, key);
      }
    });

    test(`[bucket-t53] lists by prefix in key order, without the prefix of the connection`, async () => {
      const page = await bucket.list({ prefix: 'list/' });
      testMatch.same(
        page.items.map((i) => i.key),
        ['list/a.txt', 'list/b/1.txt', 'list/b/2.txt', 'list/c.txt'],
      );
      testMatch.like(page.items[0], { size: 'list/a.txt'.length });
      testMatch.same(page.prefixes, []);
      assert.equal(page.cursor, undefined);
    });

    test(`[bucket-t54] groups keys under a delimiter`, async () => {
      const page = await bucket.list({ prefix: 'list/', delimiter: '/' });
      testMatch.same(
        page.items.map((i) => i.key),
        ['list/a.txt', 'list/c.txt'],
      );
      testMatch.same(page.prefixes, ['list/b/']);
    });

    test(`[bucket-t55] pages with a limit and a cursor, every key once`, async () => {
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

  describe(`errors`, () => {
    test(`[bucket-t56] a missing object is BucketObjectNotFoundError with the bucket, op and key`, async () => {
      const error = await bucket.get('missing.bin').then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof BucketObjectNotFoundError);
      testMatch.like(error.params, {
        connection: bucket.name,
        driver: bucket.tech,
        op: 'get',
        key: 'missing.bin',
      });
      await assert.rejects(bucket.read('missing.bin'), BucketObjectNotFoundError);
      await assert.rejects(bucket.stat('missing.bin'), BucketObjectNotFoundError);
    });

    test(`[bucket-t57] canOverwrite: false refuses an existing key`, async () => {
      await bucket.put('once.txt', 'first', { canOverwrite: false });
      await assert.rejects(
        bucket.put('once.txt', 'second', { canOverwrite: false }),
        BucketConflictError,
      );
      assert.equal(text(await bucket.read('once.txt')), 'first');
    });

    test(`[bucket-t58] a copy to an existing key with canOverwrite: false, or of a missing key, fails`, async () => {
      await assert.rejects(
        bucket.copy('bytes.bin', 'once.txt', { canOverwrite: false }),
        BucketConflictError,
      );
      await assert.rejects(bucket.copy('missing.bin', 'other.bin'), BucketObjectNotFoundError);
    });

    test(`[bucket-t59] a range after the end is BucketRangeError`, async () => {
      await assert.rejects(bucket.get('range.txt', { range: { start: 50 } }), BucketRangeError);
    });

    test(`[bucket-t60] a wrong key is BucketInputError naming the field`, async () => {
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

    test(`[bucket-t61] a stream that fails before it is read never ends the process; put rejects`, async () => {
      const missing = createReadStream(
        join(tmpdir(), `leyyo-bucket-missing-${String(Date.now())}`),
      );
      await assert.rejects(bucket.put('missing.txt', missing));
      const refused = Readable.from([Buffer.from('x')]);
      await assert.rejects(bucket.put('a//b', refused), BucketInputError);
      assert.equal(refused.destroyed, true);
    });

    test(`[bucket-t362] a source stream that breaks is BucketInputError, never a lost storage, and leaves no object`, async () => {
      // As the request of a client that aborts its upload.
      const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      async function* broken(): AsyncGenerator<Uint8Array> {
        yield new Uint8Array(70_000);
        await Promise.reject(reset);
      }
      const failure = await testTool.rejectionOf(bucket.put('broken.bin', broken()));
      assert.ok(failure instanceof BucketInputError);
      testMatch.like(failure.params, { field: 'body', reason: 'source-failed' });
      assert.equal(await bucket.exists('broken.bin'), false);
    });

    test(`[bucket-t371] an upload stopped by its signal leaves the object as it was`, async () => {
      await bucket.put('stopped.txt', 'old');
      const controller = new AbortController();
      const reason = new DeveloperError('leyyo.bucket.suite.stopped', 'The caller stopped');
      let isReading = false;
      async function* endless(): AsyncGenerator<Uint8Array> {
        yield new TextEncoder().encode('new-');
        isReading = true;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      const running = testTool.rejectionOf(
        bucket.put('stopped.txt', Readable.toWeb(Readable.from(endless())) as ReadableStream, {
          signal: controller.signal,
        }),
      );
      await testTool.until(() => isReading, { timeoutMs: 3000, intervalMs: 5 });
      controller.abort(reason);
      assert.equal(await running, reason);
      await testTool.settle(200);
      assert.equal(new TextDecoder().decode(await bucket.read('stopped.txt')), 'old');
    });

    test(`[bucket-t372] a download whose object is overwritten meanwhile gives every byte or fails, never a part as the whole`, async () => {
      const size = 24 * 1024 * 1024;
      await bucket.put('replaced.bin', new Uint8Array(size));
      const reader = (await bucket.get('replaced.bin')).body.getReader();
      let received = (await reader.read()).value?.byteLength ?? 0;
      // Not waited for: MinIO holds an overwrite back until the reader is done.
      const overwriting = bucket.put('replaced.bin', 'short');
      overwriting.catch(() => undefined);
      await testTool.settle(300);
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          received += chunk.value.byteLength;
        }
      } catch (e) {
        assert.ok(e instanceof BaseError);
        received = size;
      }
      assert.equal(received, size);
      await overwriting;
    }, 30_000);

    test(`[bucket-t363] of several puts at once with canOverwrite: false one wins, only one where the storage writes conditionally`, async () => {
      for (let round = 0; round < 2; round += 1) {
        const key = `race/put-${String(round)}.txt`;
        const outcomes = await Promise.allSettled(
          Array.from({ length: 8 }, (_, index) =>
            bucket.put(key, `writer ${String(index)}`, { canOverwrite: false }),
          ),
        );
        const winner = outcomes.findIndex((o) => o.status === 'fulfilled');
        assertRace(outcomes, bucket.isPutCreateAtomic);
        if (bucket.isPutCreateAtomic) {
          assert.equal(
            new TextDecoder().decode(await bucket.read(key)),
            `writer ${String(winner)}`,
          );
        }
      }
    }, 30_000);

    test(`[bucket-t364] of several copies at once with canOverwrite: false one wins, only one where the storage copies conditionally`, async () => {
      await bucket.put('race/source.txt', 'source');
      for (let round = 0; round < 2; round += 1) {
        const key = `race/copy-${String(round)}.txt`;
        const outcomes = await Promise.allSettled(
          Array.from({ length: 8 }, () =>
            bucket.copy('race/source.txt', key, { canOverwrite: false }),
          ),
        );
        assertRace(outcomes, bucket.isCopyCreateAtomic);
      }
    }, 30_000);
  });

  describe(`links`, () => {
    const fetchLink = target.fetchLink;

    test.skipIf(fetchLink === undefined)(`[bucket-t62] a get link reads the object`, async () => {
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

    test.skipIf(fetchLink === undefined)(`[bucket-t63] a put link writes the object`, async () => {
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

    test.skipIf(fetchLink === undefined)(
      `[bucket-t271] a put link that binds the size takes a body of that size and refuses another`,
      async () => {
        if (fetchLink === undefined) {
          return;
        }
        const options = {
          method: 'put',
          contentType: 'text/plain',
          contentLengthBytes: 5,
        } as const;
        if (!bucket.canBindSize) {
          // The storage cannot bind it, so the link is never signed without the bound.
          await assert.rejects(bucket.signUrl('sized.txt', options), DeveloperError);
          return;
        }
        const send = async (body: string): Promise<number> => {
          const url = await bucket.signUrl('sized.txt', options);
          const answer = await fetchLink(url, {
            method: 'PUT',
            body: new TextEncoder().encode(body),
            headers: { 'content-type': 'text/plain' },
            contentLengthBytes: 5,
          });
          await answer.arrayBuffer();
          return answer.status;
        };
        assert.ok((await send('12345')) < 300);
        assert.ok((await send('123456')) >= 400);
        assert.ok((await send('1234')) >= 400);
        assert.equal(text(await bucket.read('sized.txt')), '12345');
      },
    );

    test(`[bucket-t272] a size of a link is a whole number on a put link, where the driver binds it`, async () => {
      if (!bucket.hasLinks) {
        // Without links the base refuses the link itself, before its size.
        testMatch.like(
          await testTool.rejectionOf(
            bucket.signUrl('sized.txt', { method: 'put', contentLengthBytes: 5 }),
          ),
          { code: 'leyyo.bucket.no-links' },
        );
        return;
      }
      for (const contentLengthBytes of [-1, 1.5, Number.NaN]) {
        const error = await testTool.rejectionOf(
          bucket.signUrl('sized.txt', { method: 'put', contentLengthBytes }),
        );
        assert.ok(error instanceof BucketInputError, String(contentLengthBytes));
        testMatch.like(error.params, { field: 'contentLengthBytes', reason: 'out-of-range' });
      }
      const get = await testTool.rejectionOf(
        bucket.signUrl('sized.txt', { contentLengthBytes: 5 }),
      );
      assert.ok(get instanceof BucketInputError);
      testMatch.like(get.params, { field: 'contentLengthBytes', reason: 'put-only' });
      // A storage that binds it signs a valid size in bucket-t271 (signing may need credentials the
      // suite has not, as GCS); one that cannot refuses every size.
      if (!bucket.canBindSize) {
        testMatch.like(
          await testTool.rejectionOf(
            bucket.signUrl('sized.txt', { method: 'put', contentLengthBytes: 0 }),
          ),
          { code: 'leyyo.bucket.no-size-binding' },
        );
      }
    });
  });

  describe(`multipart`, () => {
    test(`[bucket-t299] writes parts in any order and completes them into one object with its media type and metadata`, async () => {
      if (!bucket.hasMultipart) {
        return;
      }
      const first = new Uint8Array(Math.max(1, bucket.partLimits.minPartBytes)).fill(97);
      const upload = await bucket.startMultipart('parts/whole.txt', {
        contentType: 'text/plain',
        metadata: { kind: 'parts' },
      });
      assert.equal(upload.key, 'parts/whole.txt');
      assert.notEqual(upload.uploadId, '');
      // The second part first; the completion puts them together by number.
      const second = await bucket.putPart(upload, 2, new TextEncoder().encode('tail'));
      const one = await bucket.putPart(upload, 1, first);
      testMatch.like(one, { partNumber: 1, sizeBytes: first.byteLength });
      assert.equal(await bucket.exists('parts/whole.txt'), false);
      const done = await bucket.completeMultipart(upload, [one, second]);
      assert.equal(done.key, 'parts/whole.txt');
      const read = await bucket.read('parts/whole.txt', { maxBytes: first.byteLength + 4 });
      assert.equal(read.byteLength, first.byteLength + 4);
      assert.equal(text(read.subarray(first.byteLength)), 'tail');
      assert.equal(read[0], 97);
      testMatch.like(await bucket.stat('parts/whole.txt'), {
        size: first.byteLength + 4,
        contentType: 'text/plain',
        metadata: { kind: 'parts' },
      });
    }, 60_000);

    test(`[bucket-t339] a part is not read after putPart settles, so a caller fills one buffer again for the next part`, async () => {
      if (!bucket.hasMultipart) {
        return;
      }
      // At least the four bytes of the second part, where a storage takes parts of any size.
      const buffer = new Uint8Array(Math.max(4, bucket.partLimits.minPartBytes)).fill(97);
      const upload = await bucket.startMultipart('parts/reused.bin');
      const one = await bucket.putPart(upload, 1, buffer);
      // The bytes of the first part are gone from the caller's side before the second is written.
      buffer.fill(98);
      const two = await bucket.putPart(upload, 2, buffer.subarray(0, 4));
      buffer.fill(99);
      await bucket.completeMultipart(upload, [one, two]);
      const read = await bucket.read('parts/reused.bin', { maxBytes: buffer.byteLength + 4 });
      assert.equal(read.byteLength, buffer.byteLength + 4);
      assert.equal(
        read.subarray(0, buffer.byteLength).every((b) => b === 97),
        true,
      );
      assert.equal(text(read.subarray(buffer.byteLength)), 'bbbb');
    }, 60_000);

    test(`[bucket-t300] an aborted or completed upload is gone; aborting one that is gone is no error`, async () => {
      if (!bucket.hasMultipart) {
        return;
      }
      const aborted = await bucket.startMultipart('parts/aborted.txt');
      const part = await bucket.putPart(aborted, 1, new TextEncoder().encode('x'));
      await bucket.abortMultipart(aborted);
      await assert.doesNotReject(bucket.abortMultipart(aborted));
      await assert.rejects(bucket.completeMultipart(aborted, [part]), BucketObjectNotFoundError);
      assert.equal(await bucket.exists('parts/aborted.txt'), false);
      const completed = await bucket.startMultipart('parts/completed.txt');
      const only = await bucket.putPart(completed, 1, new TextEncoder().encode('y'));
      await bucket.completeMultipart(completed, [only]);
      await assert.rejects(
        bucket.putPart(completed, 2, new TextEncoder().encode('z')),
        BucketObjectNotFoundError,
      );
      assert.equal(text(await bucket.read('parts/completed.txt')), 'y');
    });

    test(`[bucket-t377] uploads of one key never touch each other, nor a stream put meanwhile`, async () => {
      if (!bucket.hasMultipart) {
        return;
      }
      const size = Math.max(4, bucket.partLimits.minPartBytes);
      const [one, two] = [
        await bucket.startMultipart('parts/shared.bin'),
        await bucket.startMultipart('parts/shared.bin'),
      ];
      const ofOne = await bucket.putPart(one, 1, new Uint8Array(size).fill(97));
      const ofTwo = await bucket.putPart(two, 1, new Uint8Array(size).fill(98));
      const chunk = new Uint8Array(1024 * 1024).fill(99);
      const chunks = Array.from({ length: 20 }, () => chunk);
      await bucket.put('parts/shared.bin', Readable.from(chunks), {
        contentType: 'application/octet-stream',
      });
      assert.equal((await bucket.stat('parts/shared.bin')).size, 20 * chunk.byteLength);
      const firstOf = async (): Promise<number | undefined> =>
        (await bucket.read('parts/shared.bin'))[0];
      await bucket.completeMultipart(one, [ofOne]);
      assert.equal(await firstOf(), 97);
      await bucket.completeMultipart(two, [ofTwo]);
      assert.equal(await firstOf(), 98);
    }, 60_000);

    test(`[bucket-t301] wrong part numbers, bytes and part lists are BucketInputError naming the field`, async () => {
      if (!bucket.hasMultipart) {
        return;
      }
      const upload = await bucket.startMultipart('parts/wrong.txt');
      const bytes = new TextEncoder().encode('ab');
      const { maxParts, minPartBytes } = bucket.partLimits;
      const cases: [() => Promise<unknown>, string, string][] = [
        [() => bucket.putPart(upload, 0, bytes), 'partNumber', 'out-of-range'],
        [() => bucket.putPart(upload, maxParts + 1, bytes), 'partNumber', 'out-of-range'],
        [() => bucket.putPart(upload, 1, new Uint8Array(0)), 'bytes', 'out-of-range'],
        [() => bucket.putPart({ ...upload, uploadId: '' }, 1, bytes), 'uploadId', 'empty'],
        [() => bucket.completeMultipart(upload, []), 'parts', 'empty'],
      ];
      const part = await bucket.putPart(upload, 1, bytes);
      const two = { ...part, partNumber: 2 };
      cases.push([() => bucket.completeMultipart(upload, [two, part]), 'parts', 'not-in-order']);
      if (minPartBytes > bytes.byteLength) {
        cases.push([() => bucket.completeMultipart(upload, [part, two]), 'parts', 'too-small']);
      }
      // A part the storage does not have: an entity tag of another write.
      cases.push([
        () => bucket.completeMultipart(upload, [{ ...part, etag: '0'.repeat(32) }]),
        'parts',
        'unknown-part',
      ]);
      for (const [call, field, reason] of cases) {
        const error = await testTool.rejectionOf(call());
        assert.ok(error instanceof BucketInputError, `${field} ${reason}: ${String(error)}`);
        testMatch.like(error.params, { field, reason });
      }
      await bucket.abortMultipart(upload);
    });
  });

  describe(`connection`, () => {
    test(`[bucket-t64] answers the ping and gives the native client while open`, async () => {
      await assert.doesNotReject(bucket.ping());
      assert.equal(bucket.isConnected, true);
      assert.notEqual(bucket.native, undefined);
    });

    test(`[bucket-t65] a closed bucket does nothing and has no native client`, async () => {
      const other = target.attach(`suite-${suffix}-closed`, `leyyo-suite/${suffix}`);
      await other.connect();
      await other.close();
      assert.equal(other.isConnected, false);
      await assert.rejects(other.put('closed.txt', 'x'), BucketUnavailableError);
      await assert.rejects(other.ping(), BucketUnavailableError);
      assert.throws(() => other.native, DeveloperError);
    });

    // The last block: Vitest has collected the ones above (depth first), so every id is known.
    // A throw fails the file at collection, also when the suite is skipped for want of a server.
    const unknown = Object.keys(target.gaps ?? {}).filter((g) => !ids.has(g));
    if (unknown.length > 0) {
      throw new DeveloperError(
        'leyyo.bucket.unknown-gap',
        'A gap of the bucket suite names no test of it; key gaps by test id (`bucket-t47`)',
        { gaps: unknown },
      );
    }
  });
}
