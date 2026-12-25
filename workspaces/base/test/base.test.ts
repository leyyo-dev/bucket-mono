import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DeveloperError, errorTexts, Injectable, logger } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  bucketDigest,
  BucketHost,
  BucketInputError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketObjectTooLargeError,
  bucketPager,
  BucketQuotaError,
  BucketRangeError,
  BucketReportedError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
  InjectBucket,
  type BucketBase,
  type BucketListItem,
} from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { FakeBucket, fakeLibraryError, OtherBucket } from './fake.ts';

const OPTIONS = { name: 'files' };

afterEach(() => {
  buckets.$testReset();
});

describe('pool', () => {
  test('[bucket-t66] gets a bucket typed by its class, and checks the class', () => {
    const avatars = FakeBucket.create('avatars').configure(OPTIONS).attach();
    assert.equal(buckets.get(FakeBucket, 'avatars'), avatars);
    assert.equal(
      testTool.codeOf(() => buckets.get(OtherBucket, 'avatars')),
      'leyyo.bucket.wrong-class',
    );
  });
});

describe('setup', () => {
  test('[bucket-t67] .configure() is called once', () => {
    assert.equal(
      testTool.codeOf(() => FakeBucket.create('a').configure(OPTIONS).configure(OPTIONS)),
      'leyyo.core.setup.repeated-option',
    );
  });

  test('[bucket-t68] wrong options stop the connection at bootstrap', async () => {
    for (const options of [
      { name: '' },
      { name: 'files', prefix: '/abs' },
      { name: 'files', prefix: 'a//b' },
      { name: 'files', linkTtlSeconds: 0 },
      { name: 'files', linkTtlSeconds: 700_000 },
      { name: 'files', requestTimeoutMs: -1 },
      { name: 'files', requestTimeoutMs: Number.POSITIVE_INFINITY },
      { name: 'files', requestTimeoutMs: 2_147_483_648 },
      { name: 'files', requestTimeoutMs: 1.5 },
      { name: 'files', downloadIdleTimeoutMs: -1 },
      { name: 'files', downloadIdleTimeoutMs: 2_147_483_648 },
    ]) {
      const bucket = FakeBucket.create().configure(options).attach();
      const error = await testTool.rejectionOf(bucket.connect());
      assert.equal(
        error instanceof DeveloperError ? error.code : undefined,
        'leyyo.bucket.invalid-options',
      );
      buckets.$testReset();
    }
  });

  test('[bucket-t69] the memory bucket is named after the connection without .configure()', () => {
    const bucket = BucketMemory.create('avatars').configure({}).attach();
    assert.equal(bucket.bucketName, 'avatars');
    assert.equal(bucket.prefix, undefined);
    assert.equal(bucket.tech, 'memory');
  });
});

describe('host', () => {
  test('[bucket-t70] a missing bucket stops the bootstrap with a mapped error', async () => {
    const bucket = FakeBucket.create('broken').configure(OPTIONS).attach();
    bucket.failCheck = fakeLibraryError('missing-bucket', 'NoSuchBucket');
    const error = await testTool.rejectionOf(new BucketHost().connect());
    assert.ok(error instanceof BucketNotFoundError);
    testMatch.like(error.params, {
      connection: 'broken',
      op: 'connect',
    });
    assert.equal(bucket.isConnected, false);
  });

  test('[bucket-t71] a second connect shares the open in flight; close waits for it and closes its client', async () => {
    const bucket = FakeBucket.create('slow').configure(OPTIONS).attach();
    let release: () => void = () => undefined;
    bucket.openGate = new Promise((resolve) => {
      release = resolve;
    });
    const connecting = bucket.connect();
    const second = bucket.connect();
    const closing = bucket.close();
    release();
    await Promise.all([connecting, second, closing]);
    assert.equal(bucket.opens, 1);
    assert.equal(bucket.shuts, 1);
    assert.equal(bucket.isConnected, false);
  });

  test('[bucket-t72] a bucket that fails to close is logged as a warning with its name; the others still close', async () => {
    const broken = FakeBucket.create('broken').configure(OPTIONS).attach();
    const other = FakeBucket.create('other').configure(OPTIONS).attach();
    await broken.connect();
    await other.connect();
    broken.failClose = fakeLibraryError('other', 'disk full');
    const lines = logger.$testCapture();
    try {
      await new BucketHost().close();
    } finally {
      logger.$testReset();
    }
    assert.equal(other.isConnected, false);
    const warned = lines.filter((l) => l.level === 'warn');
    assert.equal(warned.length, 1);
    testMatch.like(warned[0], {
      message: 'a bucket failed to close',
      fields: { bucket: 'broken' },
    });
  });

  test('[bucket-t322] a connection that does not close in time is named in a warning; the others still close', async () => {
    const hung = FakeBucket.create('hung').configure(OPTIONS).attach();
    const other = FakeBucket.create('other').configure(OPTIONS).attach();
    await hung.connect();
    await other.connect();
    vi.spyOn(hung, 'close').mockReturnValue(new Promise<void>(() => undefined));
    const lines = logger.$testCapture();
    try {
      const signal = new AbortController().signal;
      await new BucketHost().close({ stage: 'shutdown', signal, timeoutMs: 20 });
    } finally {
      logger.$testReset();
      vi.restoreAllMocks();
    }
    assert.equal(other.isConnected, false);
    const late = lines.filter((l) => l.level === 'warn');
    assert.equal(late.length, 1);
    testMatch.like(late[0], {
      message: 'a bucket did not close in time',
      fields: { area: 'bucket', connection: 'hung', timeoutMs: 10 },
    });
  });
});

describe('operations and errors', () => {
  test('[bucket-t73] works under the prefix and gives keys without it', async () => {
    const bucket = FakeBucket.create()
      .configure({ name: 'files', prefix: 'tenants/acme/' })
      .attach();
    await bucket.connect();
    assert.equal(bucket.prefix, 'tenants/acme');
    await bucket.put('a/1.txt', '1');
    testMatch.same([...bucket.native.keys()], ['tenants/acme/a/1.txt']);
    assert.equal((await bucket.stat('a/1.txt')).key, 'a/1.txt');
    testMatch.same((await bucket.list({ delimiter: '/' })).prefixes, ['a/']);
    testMatch.same(
      (await bucket.list()).items.map((i) => i.key),
      ['a/1.txt'],
    );
  });

  test('[bucket-t74] does nothing before connect', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await assert.rejects(bucket.put('a', 'x'), BucketUnavailableError);
    await assert.rejects(bucket.ping(), BucketUnavailableError);
    assert.equal(
      testTool.codeOf(() => bucket.native),
      'leyyo.bucket.not-open',
    );
  });

  test('[bucket-t75] maps the errors of the library, the original as the cause', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    const original = fakeLibraryError('auth', 'SignatureDoesNotMatch');
    bucket.failWrite = original;
    const error = await testTool.rejectionOf(bucket.put('a.txt', 'x'));
    assert.ok(error instanceof BucketAuthenticationError);
    testMatch.like(error.params, {
      connection: 'main',
      op: 'put',
      key: 'a.txt',
    });
    assert.ok(error.$causes.includes(original));
  });

  test('[bucket-t76] an unknown error is BucketStorageError; an error of the platform stays', () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    const error = bucket.mapError(fakeLibraryError('other'), 'multipart');
    assert.ok(error instanceof BucketStorageError);
    testMatch.like(error.params, { op: 'multipart' });
    const own = new BucketUnavailableError({ connection: 'x', op: 'y' });
    assert.equal(bucket.mapError(own), own);
  });

  test('[bucket-t77] checks ranges, link times, list prefixes and bodies before the storage', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    await bucket.put('a.txt', 'abc');
    const cases: [Promise<unknown>, string][] = [
      [bucket.get('a.txt', { range: { start: -1 } }), 'range'],
      [bucket.get('a.txt', { range: { start: 2, end: 1 } }), 'range'],
      [bucket.signUrl('a.txt', { expiresInSeconds: 0 }), 'expiresInSeconds'],
      [bucket.list({ prefix: '/a' }), 'prefix'],
      [bucket.list({ delimiter: '' }), 'delimiter'],
      [bucket.put('b.txt', 42 as unknown as string), 'body'],
      [bucket.put('b.txt', 'x', { metadata: { name: 'ü' } }), 'metadata'],
      [bucket.put('b.txt', 'x', { metadata: { name: 'x'.repeat(3000) } }), 'metadata'],
      [bucket.put('k'.repeat(1025), 'x'), 'key'],
    ];
    for (const [promise, field] of cases) {
      const error = await testTool.rejectionOf(promise);
      assert.ok(error instanceof BucketInputError, field);
      assert.equal(error.params['field'], field);
    }
  });

  test('[bucket-t78] a stream cannot be written with canOverwrite: false', async () => {
    const { Readable } = await import('node:stream');
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    const error = await testTool.rejectionOf(
      bucket.put('a.txt', Readable.from(['x']), { canOverwrite: false }),
    );
    assert.equal((error as DeveloperError).code, 'leyyo.bucket.stream-create-only');
  });

  test('[bucket-t79] a list limit outside 1 to 1000 is corrected, not refused', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    await bucket.put('a.txt', 'a');
    await bucket.put('b.txt', 'b');
    assert.equal((await bucket.list({ limit: 0 })).items.length, 1);
    assert.equal((await bucket.list({ limit: 5000 })).items.length, 2);
  });

  test('[bucket-t80] signs a link with the time of the bucket by default', async () => {
    const bucket = FakeBucket.create().configure({ name: 'files', linkTtlSeconds: 120 }).attach();
    await bucket.connect();
    const before = Math.floor(Date.now() / 1000);
    const url = new URL(await bucket.signUrl('a b/ç.txt'));
    assert.equal(url.pathname, '/a%20b/%C3%A7.txt');
    assert.ok(Number(url.searchParams.get('expires')) - before >= 119);
    assert.equal(url.searchParams.get('method'), 'get');
  });

  test('[bucket-t81] a list prefix with a . or .. segment is refused', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    for (const prefix of ['..', '../', 'a/../', 'a/..', './a', 'a/./b']) {
      const error = await testTool.rejectionOf(bucket.list({ prefix }));
      assert.ok(error instanceof BucketInputError, prefix);
      testMatch.like(error.params, {
        field: 'prefix',
        reason: 'dot-segment',
      });
    }
    await bucket.put('..a/.b', 'x');
    testMatch.same(
      (await bucket.list({ prefix: '..a/.b' })).items.map((i) => i.key),
      ['..a/.b'],
    );
  });

  test('[bucket-t82] read buffers at most maxBytes, 64 MiB by default', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    await bucket.put('a.txt', 'abcdef');
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt', { maxBytes: 6 })), 'abcdef');
    const error = await testTool.rejectionOf(bucket.read('a.txt', { maxBytes: 5 }));
    assert.ok(error instanceof BucketObjectTooLargeError);
    testMatch.like(error.params, { maxBytes: 5 });
    await bucket.put('big.bin', new Uint8Array(64 * 1024 * 1024 + 1));
    assert.ok(
      (await testTool.rejectionOf(bucket.read('big.bin'))) instanceof BucketObjectTooLargeError,
    );
    const wrong = await testTool.rejectionOf(bucket.read('a.txt', { maxBytes: 0 }));
    assert.equal((wrong as BucketInputError).params['field'], 'maxBytes');
  });

  test('[bucket-t83] a put link binds a media type and a get link answers as an attachment', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    const put = new URL(await bucket.signUrl('a.html', { method: 'put' }));
    assert.equal(put.searchParams.get('type'), 'application/octet-stream');
    const typed = new URL(
      await bucket.signUrl('a.png', { method: 'put', contentType: 'image/png' }),
    );
    assert.equal(typed.searchParams.get('type'), 'image/png');
    const get = new URL(await bucket.signUrl('a.html'));
    assert.equal(get.searchParams.get('disposition'), 'attachment');
    assert.equal(get.searchParams.get('type'), null);
    const inline = new URL(await bucket.signUrl('a.png', { contentDisposition: 'inline' }));
    assert.equal(inline.searchParams.get('disposition'), 'inline');
  });

  test('[bucket-t273] a put link carries the size it binds to the driver', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    assert.equal(bucket.canBindSize, true);
    const sized = new URL(await bucket.signUrl('a.bin', { method: 'put', contentLengthBytes: 0 }));
    assert.equal(sized.searchParams.get('length'), '0');
    const free = new URL(await bucket.signUrl('a.bin', { method: 'put' }));
    assert.equal(free.searchParams.get('length'), null);
  });
  test('[bucket-t84] a failure a driver reports itself becomes its class, with the bucket, the operation and the key', () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    const reported = new BucketReportedError(BucketConflictError, 'The target exists');
    const error = bucket.mapError(reported, 'copy', 'a.txt');
    assert.ok(error instanceof BucketConflictError);
    testMatch.like(error.params, { connection: 'main', op: 'copy', key: 'a.txt' });
    assert.ok(error.$causes.includes(reported));
    const cause = fakeLibraryError('other', 'no such file');
    const wrapped = BucketReportedError.of(BucketObjectNotFoundError, 'Gone', cause);
    assert.equal(wrapped.kind, BucketObjectNotFoundError);
    assert.ok(bucket.mapError(wrapped, 'get') instanceof BucketObjectNotFoundError);
  });

  test('[bucket-t351] a missing object answers a caller with its key and no connection or driver, while the service reads them', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    const missing = await testTool.rejectionOf(bucket.stat('a.txt'));
    assert.ok(missing instanceof BucketObjectNotFoundError);
    testMatch.like(missing.params, { connection: 'main', driver: bucket.tech, key: 'a.txt' });
    assert.ok(missing.message.includes('main'));
    const json = missing.toPublicJSON();
    assert.deepEqual(json.params, { op: 'stat', key: 'a.txt' });
    assert.equal(json.message, 'Bucket has no object of this key (stat)');
    assert.equal(errorTexts.localize(missing), json.message);
  });

  test('[bucket-t352] every error class of the package keeps the connection and the driver out of an answer', () => {
    const params = { connection: 'main', driver: 'fake', op: 'get', key: 'a.txt', maxBytes: 10 };
    for (const cls of [
      BucketAuthenticationError,
      BucketConflictError,
      BucketInputError,
      BucketNotFoundError,
      BucketObjectNotFoundError,
      BucketObjectTooLargeError,
      BucketQuotaError,
      BucketRangeError,
      BucketStorageError,
      BucketTimeoutError,
      BucketUnavailableError,
    ]) {
      const error = new cls(params);
      assert.deepEqual(
        error.toPublicJSON().params,
        { op: 'get', key: 'a.txt', maxBytes: 10 },
        cls.name,
      );
      assert.equal(error.params['connection'], 'main', cls.name);
      assert.equal(error.params['driver'], 'fake', cls.name);
    }
    const reported = new BucketReportedError(BucketStorageError, 'lost', params);
    assert.equal(reported.toPublicJSON().params['connection'], undefined);
    assert.equal(reported.params['connection'], 'main');
  });
});

describe('injection', () => {
  test('[bucket-t85] injects a bucket by its name and by its class', () => {
    @Injectable()
    class AvatarService {
      @InjectBucket()
      accessor main!: BucketBase;
      @InjectBucket('avatars')
      accessor avatars!: BucketBase;
      @InjectBucket(FakeBucket, 'avatars')
      accessor typed!: FakeBucket;
      @InjectBucket(OtherBucket, 'avatars')
      accessor wrong!: OtherBucket;
    }
    const service = new AvatarService();
    const main = FakeBucket.create().configure(OPTIONS).attach();
    const avatars = FakeBucket.create('avatars').configure(OPTIONS).attach();
    assert.equal(service.main, main);
    assert.equal(service.avatars, avatars);
    assert.equal(service.typed, avatars);
    assert.equal(
      testTool.codeOf(() => service.wrong),
      'leyyo.bucket.wrong-class',
    );
  });
});

describe('digest', () => {
  test('[bucket-t341] a tag is the head of the SHA-256, of shared memory too; an MD5 of more than a slice lets the event loop turn', async () => {
    const bytes = new Uint8Array(1_200_000).map((_, index) => index % 251);
    const head = (data: Uint8Array): string =>
      createHash('sha256').update(data).digest('hex').slice(0, 32);
    assert.equal(await bucketDigest.tagOf(bytes), head(bytes));
    assert.equal(
      await bucketDigest.tagOf(bytes.subarray(7, 1_000)),
      head(bytes.subarray(7, 1_000)),
    );
    // Web Crypto refuses shared memory; the tag is the same hash all the same.
    const shared = new Uint8Array(new SharedArrayBuffer(bytes.byteLength));
    shared.set(bytes);
    assert.equal(await bucketDigest.tagOf(shared), head(bytes));
    let turns = 0;
    const counted = setImmediate(() => {
      turns++;
    });
    // Bytes of one slice or less are hashed at once: nothing else runs in between.
    await bucketDigest.md5Of(bytes.subarray(0, 512 * 1024));
    assert.equal(turns, 0);
    const md5 = await bucketDigest.md5Of(bytes);
    clearImmediate(counted);
    assert.equal(md5.toString('hex'), createHash('md5').update(bytes).digest('hex'));
    assert.equal(turns, 1);
  });
});

describe('pager', () => {
  const item = (key: string): BucketListItem => ({
    key,
    size: 1,
    etag: 'e',
    lastModified: new Date(0),
  });
  const items = ['p/b/2', 'p/a', 'p/b/1', 'p/c', 'q/x'].map(item);

  test('[bucket-t86] keeps the prefix, sorts and groups under the delimiter', () => {
    const page = bucketPager.page(items, { prefix: 'p/', delimiter: '/', limit: 10 });
    testMatch.same(
      page.items.map((i) => i.key),
      ['p/a', 'p/c'],
    );
    testMatch.same(page.prefixes, ['p/b/']);
    assert.equal(page.cursor, undefined);
  });

  test('[bucket-t87] never splits a group between pages', () => {
    const first = bucketPager.page(items, { prefix: 'p/', delimiter: '/', limit: 2 });
    testMatch.same([...first.items.map((i) => i.key), ...first.prefixes], ['p/a', 'p/b/']);
    const second = bucketPager.page(items, {
      prefix: 'p/',
      delimiter: '/',
      limit: 2,
      ...(first.cursor === undefined ? {} : { cursor: first.cursor }),
    });
    testMatch.same(
      second.items.map((i) => i.key),
      ['p/c'],
    );
    assert.equal(second.cursor, undefined);
  });
});

describe('time limits (dsr.10.3)', () => {
  /** The time-limit helpers a driver gets from the base. */
  interface Limits {
    requestTimeoutOf(fallback?: number): number;
    idleRead(source: ReadableStream<Uint8Array>, ms: number): ReadableStream<Uint8Array>;
    idleWrite<T>(
      body: ReadableStream<Uint8Array>,
      ms: number,
      write: (body: ReadableStream<Uint8Array>) => Promise<T>,
    ): Promise<T>;
  }

  let count = 0;

  /** The helpers of a fake bucket with `options`. */
  function limitsOf(options: object = OPTIONS): Limits {
    count++;
    return FakeBucket.create(`limits-${String(count)}`)
      .configure(options)
      .attach() as unknown as Limits;
  }

  /** Waits `ms`. */
  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** A Node.js stream as the web stream a driver gives the helpers. */
  function web(stream: Readable): ReadableStream<Uint8Array> {
    return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  }

  /** The web stream of an upload as the Node.js stream a library takes, one chunk ahead. */
  function node(stream: ReadableStream<Uint8Array>): Readable {
    return Readable.fromWeb(stream, { highWaterMark: 1 });
  }

  /** A source of `count` chunks, one every `gapMs`, that never ends with `isOpen`. */
  function source(count: number, gapMs: number, isOpen = false): ReadableStream<Uint8Array> {
    return web(
      Readable.from(
        (async function* () {
          for (let index = 0; index < count; index++) {
            await delay(gapMs);
            yield Buffer.from('x');
          }
          if (isOpen) {
            await new Promise(() => undefined);
          }
        })(),
      ),
    );
  }

  /** All the bytes of a stream as text, read with `gapMs` between chunks. */
  async function textOf(body: ReadableStream<Uint8Array>, gapMs = 0): Promise<string> {
    let text = '';
    for await (const chunk of body) {
      text += Buffer.from(chunk).toString();
      await delay(gapMs);
    }
    return text;
  }

  test('[bucket-t88] requestTimeoutMs is 5 minutes by default, a driver may give another; 0 is accepted', async () => {
    assert.equal(limitsOf().requestTimeoutOf(), 300_000);
    assert.equal(limitsOf().requestTimeoutOf(5000), 5000);
    assert.equal(limitsOf({ ...OPTIONS, requestTimeoutMs: 0 }).requestTimeoutOf(), 0);
    const bucket = FakeBucket.create('limits-off')
      .configure({ ...OPTIONS, requestTimeoutMs: 0 })
      .attach();
    await bucket.connect();
    assert.ok(bucket.isConnected);
  });

  test('[bucket-t89] a download fails when the storage stalls, never when the reader is slow', async () => {
    const limits = limitsOf();
    const stalled = await testTool.rejectionOf(textOf(limits.idleRead(source(1, 0, true), 100)));
    assert.ok(stalled instanceof BucketReportedError && stalled.kind === BucketTimeoutError);
    assert.equal(await textOf(limits.idleRead(source(4, 60), 100)), 'xxxx');
    const big = web(Readable.from(Array.from({ length: 8 }, () => Buffer.alloc(65_536, 'y'))));
    assert.equal((await textOf(limits.idleRead(big, 100), 60)).length, 8 * 65_536);
    assert.equal(await textOf(limits.idleRead(source(2, 0), 0)), 'xx');
  });

  test('[bucket-t90] an upload fails when the storage stops taking bytes or never answers, never when the source or a working storage is slow', async () => {
    const limits = limitsOf();
    const stuck = new Writable({ write: () => undefined });
    const silent = new Writable({
      write: (_chunk, _encoding, callback) => {
        callback();
      },
      final: () => undefined,
    });
    for (const sink of [stuck, silent]) {
      const body = web(Readable.from(Array.from({ length: 64 }, () => Buffer.alloc(65_536))));
      const error = await testTool.rejectionOf(
        limits.idleWrite(body, 100, (guarded) => pipeline(node(guarded), sink)),
      );
      assert.ok(error instanceof BucketReportedError && error.kind === BucketTimeoutError);
    }
    let size = 0;
    const slow = new Writable({
      highWaterMark: 1,
      write: (chunk: Buffer, _encoding, callback) => {
        size += chunk.length;
        setTimeout(callback, 60);
      },
    });
    const body = web(Readable.from(Array.from({ length: 6 }, () => Buffer.alloc(1024))));
    await limits.idleWrite(body, 100, (guarded) => pipeline(node(guarded), slow));
    assert.equal(size, 6 * 1024);
    const taken: Buffer[] = [];
    const sink = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        taken.push(chunk);
        callback();
      },
    });
    await limits.idleWrite(source(4, 60), 100, (guarded) => pipeline(node(guarded), sink));
    assert.equal(Buffer.concat(taken).toString(), 'xxxx');
  });
  test('[bucket-t91] a download nobody reads fails after downloadIdleTimeoutMs and closes its source; a slow reader and 0 are never cut', async () => {
    const bucket = FakeBucket.create('unread')
      .configure({ name: 'unread', downloadIdleTimeoutMs: 100 })
      .attach();
    await bucket.connect();
    await bucket.put('big.bin', 'x');
    /** A source of 64 chunks of 64 KiB that stays open until it is destroyed. */
    const chunks = (): Readable =>
      Readable.from(
        (async function* () {
          for (let index = 0; index < 64; index++) {
            yield Buffer.alloc(65_536, 'y');
          }
          await new Promise(() => undefined);
        })(),
      );
    const left = chunks();
    bucket.nextBody = left;
    const unread = await bucket.get('big.bin');
    await delay(200);
    const error = await testTool.rejectionOf(unread.body.getReader().read());
    assert.ok(error instanceof BucketTimeoutError);
    await testTool.settle(10);
    assert.ok(left.destroyed);
    // A reader that takes a chunk now and then, each within the limit, is never cut.
    bucket.nextBody = Readable.from(Array.from({ length: 8 }, () => Buffer.alloc(65_536, 'y')));
    const slow = await bucket.get('big.bin');
    let size = 0;
    for await (const chunk of slow.body) {
      size += chunk.byteLength;
      await delay(60);
    }
    assert.equal(size, 8 * 65_536);
    const off = FakeBucket.create('unread-off')
      .configure({ name: 'unread-off', downloadIdleTimeoutMs: 0 })
      .attach();
    await off.connect();
    await off.put('a.txt', 'abc');
    const kept = await off.get('a.txt');
    await delay(150);
    assert.equal(await textOf(kept.body), 'abc');
  });
});

describe('multipart', () => {
  test('[bucket-t302] a driver without multipart uploads says so and the base refuses every call', async () => {
    const bucket = FakeBucket.create('no-parts').configure({ name: 'no-parts' }).attach();
    bucket.hasParts = false;
    await bucket.connect();
    assert.equal(bucket.hasMultipart, false);
    testMatch.like(bucket.partLimits, { minPartBytes: 5_242_880, maxParts: 10_000 });
    const upload = { key: 'a.bin', uploadId: 'u-1' };
    for (const call of [
      () => bucket.startMultipart('a.bin'),
      () => bucket.putPart(upload, 1, new Uint8Array([1])),
      () => bucket.completeMultipart(upload, [{ partNumber: 1, etag: 'e', sizeBytes: 1 }]),
      () => bucket.abortMultipart(upload),
    ]) {
      testMatch.like(await testTool.rejectionOf(call()), { code: 'leyyo.bucket.no-multipart' });
    }
  });
});

describe('abort signals', () => {
  test('[bucket-t373] a download that ends before its last byte fails, never as the whole object', async () => {
    const bucket = FakeBucket.create('short').configure(OPTIONS).attach();
    await bucket.connect();
    await bucket.put('a.txt', '0123456789');
    bucket.nextBody = Readable.from([Buffer.from('0123')]);
    await assert.rejects(bucket.read('a.txt'), BucketStorageError);
    bucket.nextBody = Readable.from([Buffer.from('23')]);
    const cut = await bucket.get('a.txt', { range: { start: 2, end: 6 } });
    await assert.rejects(new Response(cut.body).text(), BucketStorageError);
    // A range that ends after the object, and an empty object, are whole as they are.
    const tail = await bucket.get('a.txt', { range: { start: 8, end: 50 } });
    assert.equal(await new Response(tail.body).text(), '89');
    // A body the library decoded has a length of its own.
    bucket.nextBody = Readable.from([Buffer.from('0123')]);
    bucket.isNextDecoded = true;
    assert.equal((await bucket.read('a.txt')).byteLength, 4);
    await bucket.put('empty.txt', '');
    assert.equal((await bucket.read('empty.txt')).byteLength, 0);
    await bucket.close();
  });

  test('[bucket-t329] put, putPart, copy and completeMultipart pass the signal to the driver and reject at once with its reason', async () => {
    const bucket = FakeBucket.create('signals').configure(OPTIONS).attach();
    await bucket.connect();
    await bucket.put('source.txt', 'abc');
    const upload = await bucket.startMultipart('parts.bin');
    const part = await bucket.putPart(upload, 1, new Uint8Array([1, 2, 3]));
    bucket.signals.length = 0;
    let release: () => void = () => undefined;
    bucket.writeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: [string, (signal: AbortSignal) => Promise<unknown>][] = [
      ['put', (signal) => bucket.put('a.txt', 'x', { signal })],
      ['part', (signal) => bucket.putPart(upload, 2, new Uint8Array([4]), { signal })],
      ['copy', (signal) => bucket.copy('source.txt', 'copy.txt', { signal })],
      ['complete', (signal) => bucket.completeMultipart(upload, [part], { signal })],
    ];
    try {
      for (const [op, call] of calls) {
        const controller = new AbortController();
        const reason = fakeLibraryError('other', `${op} stalled`);
        const running = testTool.rejectionOf(call(controller.signal));
        await testTool.until(() => bucket.signals.some(([o]) => o === op), {
          timeoutMs: 1000,
          intervalMs: 1,
        });
        controller.abort(reason);
        // The storage still hangs: only the signal settles the call.
        assert.equal(await running, reason, op);
        const given = bucket.signals.find(([o]) => o === op)?.[1];
        assert.equal(given, controller.signal, op);
      }
      // An aborted signal stops a call before the driver is called.
      bucket.signals.length = 0;
      const early = new AbortController();
      const reason = fakeLibraryError('other', 'gone');
      early.abort(reason);
      assert.equal(
        await testTool.rejectionOf(bucket.put('b.txt', 'x', { signal: early.signal })),
        reason,
      );
      assert.equal(bucket.signals.length, 0);
    } finally {
      release();
    }
    // Without an abort the signal changes nothing.
    bucket.writeGate = undefined;
    const kept = new AbortController();
    testMatch.like(await bucket.put('c.txt', 'c', { signal: kept.signal }), { key: 'c.txt' });
    assert.equal(new TextDecoder().decode(await bucket.read('c.txt')), 'c');
    await bucket.close();
  });
});
