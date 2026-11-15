import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError, Injectable } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketHost,
  BucketInputError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketObjectTooLargeError,
  bucketPager,
  BucketReportedError,
  buckets,
  BucketStorageError,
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

describe('[3.1] pool', () => {
  test('[3.1.3] gets a bucket typed by its class, and checks the class', () => {
    const avatars = FakeBucket.create('avatars').configure(OPTIONS).attach();
    assert.equal(buckets.get(FakeBucket, 'avatars'), avatars);
    assert.equal(
      testTool.codeOf(() => buckets.get(OtherBucket, 'avatars')),
      'leyyo.bucket.wrong-class',
    );
  });
});

describe('[3.2] setup', () => {
  test('[3.2.2] .configure() is called once', () => {
    assert.equal(
      testTool.codeOf(() => FakeBucket.create('a').configure(OPTIONS).configure(OPTIONS)),
      'leyyo.bucket.repeated-option',
    );
  });

  test('[3.2.4] wrong options stop the connection at bootstrap', async () => {
    for (const options of [
      { name: '' },
      { name: 'files', prefix: '/abs' },
      { name: 'files', prefix: 'a//b' },
      { name: 'files', linkTtlSeconds: 0 },
      { name: 'files', linkTtlSeconds: 700_000 },
      { name: 'files', requestTimeoutMs: -1 },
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

  test('[3.2.5] the memory bucket is named after the connection without .configure()', () => {
    const bucket = BucketMemory.create('avatars').configure({}).attach();
    assert.equal(bucket.bucketName, 'avatars');
    assert.equal(bucket.prefix, undefined);
    assert.equal(bucket.tech, 'memory');
  });
});

describe('[3.3] host', () => {
  test('[3.3.3] a missing bucket stops the bootstrap with a mapped error', async () => {
    const bucket = FakeBucket.create('broken').configure(OPTIONS).attach();
    bucket.failCheck = fakeLibraryError('missing-bucket', 'NoSuchBucket');
    const error = await testTool.rejectionOf(new BucketHost().connect());
    assert.ok(error instanceof BucketNotFoundError);
    testMatch.like(error.params, {
      bucket: 'broken',
      op: 'connect',
    });
    assert.equal(bucket.isConnected, false);
  });
});

describe('[3.4] operations and errors', () => {
  test('[3.4.1] works under the prefix and gives keys without it', async () => {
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

  test('[3.4.2] does nothing before connect', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await assert.rejects(bucket.put('a', 'x'), BucketUnavailableError);
    await assert.rejects(bucket.ping(), BucketUnavailableError);
    assert.equal(
      testTool.codeOf(() => bucket.native),
      'leyyo.bucket.not-open',
    );
  });

  test('[3.4.3] maps the errors of the library, the original as the cause', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    const original = fakeLibraryError('auth', 'SignatureDoesNotMatch');
    bucket.failWrite = original;
    const error = await testTool.rejectionOf(bucket.put('a.txt', 'x'));
    assert.ok(error instanceof BucketAuthenticationError);
    testMatch.like(error.params, {
      bucket: 'main',
      op: 'put',
      key: 'a.txt',
    });
    assert.ok(error.$causes.includes(original));
  });

  test('[3.4.4] an unknown error is BucketStorageError; an error of the platform stays', () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    const error = bucket.mapError(fakeLibraryError('other'), 'multipart');
    assert.ok(error instanceof BucketStorageError);
    testMatch.like(error.params, { op: 'multipart' });
    const own = new BucketUnavailableError({ bucket: 'x', op: 'y' });
    assert.equal(bucket.mapError(own), own);
  });

  test('[3.4.5] checks ranges, link times, list prefixes and bodies before the storage', async () => {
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

  test('[3.4.6] a stream cannot be written with canOverwrite: false', async () => {
    const { Readable } = await import('node:stream');
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    const error = await testTool.rejectionOf(
      bucket.put('a.txt', Readable.from(['x']), { canOverwrite: false }),
    );
    assert.equal((error as DeveloperError).code, 'leyyo.bucket.stream-create-only');
  });

  test('[3.4.7] a list limit outside 1 to 1000 is corrected, not refused', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    await bucket.put('a.txt', 'a');
    await bucket.put('b.txt', 'b');
    assert.equal((await bucket.list({ limit: 0 })).items.length, 1);
    assert.equal((await bucket.list({ limit: 5000 })).items.length, 2);
  });

  test('[3.4.8] signs a link with the time of the bucket by default', async () => {
    const bucket = FakeBucket.create().configure({ name: 'files', linkTtlSeconds: 120 }).attach();
    await bucket.connect();
    const before = Math.floor(Date.now() / 1000);
    const url = new URL(await bucket.signUrl('a b/ç.txt'));
    assert.equal(url.pathname, '/a%20b/%C3%A7.txt');
    assert.ok(Number(url.searchParams.get('expires')) - before >= 119);
    assert.equal(url.searchParams.get('method'), 'get');
  });

  test('[3.4.9] a list prefix with a . or .. segment is refused', async () => {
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

  test('[3.4.10] read buffers at most maxBytes, 64 MiB by default', async () => {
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

  test('[3.4.11] a put link binds a media type and a get link answers as an attachment', async () => {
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
  test('[3.4.12] a failure a driver reports itself becomes its class, with the bucket, the operation and the key', () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    const reported = new BucketReportedError(BucketConflictError, 'The target exists');
    const error = bucket.mapError(reported, 'copy', 'a.txt');
    assert.ok(error instanceof BucketConflictError);
    testMatch.like(error.params, { bucket: 'main', op: 'copy', key: 'a.txt' });
    assert.ok(error.$causes.includes(reported));
    const cause = fakeLibraryError('other', 'no such file');
    const wrapped = BucketReportedError.of(BucketObjectNotFoundError, 'Gone', cause);
    assert.equal(wrapped.kind, BucketObjectNotFoundError);
    assert.ok(bucket.mapError(wrapped, 'get') instanceof BucketObjectNotFoundError);
  });
});

describe('[3.5] injection', () => {
  test('[3.5.1] injects a bucket by its name and by its class', () => {
    @Injectable()
    class AvatarService {
      @InjectBucket() accessor main!: BucketBase;
      @InjectBucket('avatars') accessor avatars!: BucketBase;
      @InjectBucket(FakeBucket, 'avatars') accessor typed!: FakeBucket;
      @InjectBucket(OtherBucket, 'avatars') accessor wrong!: OtherBucket;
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

describe('[3.6] pager', () => {
  const item = (key: string): BucketListItem => ({
    key,
    size: 1,
    etag: 'e',
    lastModified: new Date(0),
  });
  const items = ['p/b/2', 'p/a', 'p/b/1', 'p/c', 'q/x'].map(item);

  test('[3.6.1] keeps the prefix, sorts and groups under the delimiter', () => {
    const page = bucketPager.page(items, { prefix: 'p/', delimiter: '/', limit: 10 });
    testMatch.same(
      page.items.map((i) => i.key),
      ['p/a', 'p/c'],
    );
    testMatch.same(page.prefixes, ['p/b/']);
    assert.equal(page.cursor, undefined);
  });

  test('[3.6.2] never splits a group between pages', () => {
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
