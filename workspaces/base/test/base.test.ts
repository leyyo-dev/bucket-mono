import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError, Injectable } from '@leyyo/core';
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

/** The key of a developer error, or `undefined` for anything else. */
function codeOf(call: () => unknown): string | undefined {
  try {
    call();
  } catch (e) {
    return e instanceof DeveloperError ? e.code : undefined;
  }
  return undefined;
}

/** What a promise rejects with. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (e: unknown) => e,
  );
}

const OPTIONS = { name: 'files' };

afterEach(() => {
  buckets.$testReset();
});

describe('[3.1] pool', () => {
  it('[3.1.1] finds an attached bucket by its name, `main` without one', () => {
    const avatars = FakeBucket.create('avatars').configure(OPTIONS).attach();
    const unnamed = FakeBucket.create().configure(OPTIONS).attach();
    expect(unnamed.name).toBe('main');
    expect(buckets.get('avatars')).toBe(avatars);
    expect(buckets.get()).toBe(unnamed);
    expect(buckets.find('other')).toBeUndefined();
    expect(buckets.list()).toEqual([avatars, unnamed]);
  });

  it('[3.1.2] get throws for a missing name', () => {
    expect(codeOf(() => buckets.get('other'))).toBe('leyyo.bucket.not-found');
  });

  it('[3.1.3] gets a bucket typed by its class, and checks the class', () => {
    const avatars = FakeBucket.create('avatars').configure(OPTIONS).attach();
    expect(buckets.get(FakeBucket, 'avatars')).toBe(avatars);
    expect(codeOf(() => buckets.get(OtherBucket, 'avatars'))).toBe('leyyo.bucket.wrong-class');
  });

  it('[3.1.4] refuses a second bucket of the same name', () => {
    FakeBucket.create('avatars').configure(OPTIONS).attach();
    expect(codeOf(() => FakeBucket.create('avatars').configure(OPTIONS).attach())).toBe(
      'leyyo.bucket.duplicate-name',
    );
  });
});

describe('[3.2] setup', () => {
  it('[3.2.1] a setup is attached once', () => {
    const setup = FakeBucket.create('a').configure(OPTIONS);
    setup.attach();
    expect(codeOf(() => setup.attach())).toBe('leyyo.bucket.attached');
  });

  it('[3.2.2] .configure() is called once', () => {
    expect(codeOf(() => FakeBucket.create('a').configure(OPTIONS).configure(OPTIONS))).toBe(
      'leyyo.bucket.repeated-option',
    );
    expect(codeOf(() => FakeBucket.create('b').attach())).toBe('leyyo.bucket.missing-options');
  });

  it('[3.2.3] a name is kebab-case', () => {
    expect(codeOf(() => FakeBucket.create('Main').configure(OPTIONS).attach())).toBe(
      'leyyo.bucket.invalid-name',
    );
  });

  it('[3.2.4] wrong options stop the connection at bootstrap', async () => {
    for (const options of [
      { name: '' },
      { name: 'files', prefix: '/abs' },
      { name: 'files', prefix: 'a//b' },
      { name: 'files', linkTtlSeconds: 0 },
      { name: 'files', linkTtlSeconds: 700_000 },
      { name: 'files', requestTimeoutMs: -1 },
    ]) {
      const bucket = FakeBucket.create().configure(options).attach();
      const error = await rejectionOf(bucket.connect());
      expect(error instanceof DeveloperError ? error.code : undefined).toBe(
        'leyyo.bucket.invalid-options',
      );
      buckets.$testReset();
    }
  });

  it('[3.2.5] the memory bucket is named after the connection without .configure()', () => {
    const bucket = BucketMemory.create('avatars').configure({}).attach();
    expect(bucket.bucketName).toBe('avatars');
    expect(bucket.prefix).toBeUndefined();
    expect(bucket.tech).toBe('memory');
  });
});

describe('[3.3] host', () => {
  it('[3.3.1] opens every bucket at bootstrap and closes them at shutdown', async () => {
    const one = FakeBucket.create('one').configure(OPTIONS).attach();
    const two = FakeBucket.create('two').configure(OPTIONS).attach();
    const host = new BucketHost();
    await host.connect();
    expect([one.isConnected, two.isConnected]).toEqual([true, true]);
    await host.close();
    expect([one.isConnected, two.isConnected]).toEqual([false, false]);
  });

  it('[3.3.2] a setup left without attach() and its options stops the bootstrap', async () => {
    FakeBucket.create('lost');
    await expect(new BucketHost().connect()).rejects.toThrow(DeveloperError);
  });

  it('[3.3.3] a missing bucket stops the bootstrap with a mapped error', async () => {
    const bucket = FakeBucket.create('broken').configure(OPTIONS).attach();
    bucket.failCheck = fakeLibraryError('missing-bucket', 'NoSuchBucket');
    const error = await rejectionOf(new BucketHost().connect());
    expect(error).toBeInstanceOf(BucketNotFoundError);
    expect((error as BucketNotFoundError).params).toMatchObject({
      bucket: 'broken',
      op: 'connect',
    });
    expect(bucket.isConnected).toBe(false);
  });
});

describe('[3.4] operations and errors', () => {
  it('[3.4.1] works under the prefix and gives keys without it', async () => {
    const bucket = FakeBucket.create()
      .configure({ name: 'files', prefix: 'tenants/acme/' })
      .attach();
    await bucket.connect();
    expect(bucket.prefix).toBe('tenants/acme');
    await bucket.put('a/1.txt', '1');
    expect([...bucket.native.keys()]).toEqual(['tenants/acme/a/1.txt']);
    expect((await bucket.stat('a/1.txt')).key).toBe('a/1.txt');
    expect((await bucket.list({ delimiter: '/' })).prefixes).toEqual(['a/']);
    expect((await bucket.list()).items.map((i) => i.key)).toEqual(['a/1.txt']);
  });

  it('[3.4.2] does nothing before connect', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await expect(bucket.put('a', 'x')).rejects.toThrow(BucketUnavailableError);
    await expect(bucket.ping()).rejects.toThrow(BucketUnavailableError);
    expect(codeOf(() => bucket.native)).toBe('leyyo.bucket.not-open');
  });

  it('[3.4.3] maps the errors of the library, the original as the cause', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    const original = fakeLibraryError('auth', 'SignatureDoesNotMatch');
    bucket.failWrite = original;
    const error = await rejectionOf(bucket.put('a.txt', 'x'));
    expect(error).toBeInstanceOf(BucketAuthenticationError);
    expect((error as BucketAuthenticationError).params).toMatchObject({
      bucket: 'main',
      op: 'put',
      key: 'a.txt',
    });
    expect((error as BucketAuthenticationError).$causes).toContain(original);
  });

  it('[3.4.4] an unknown error is BucketStorageError; an error of the platform stays', () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    const error = bucket.mapError(fakeLibraryError('other'), 'multipart');
    expect(error).toBeInstanceOf(BucketStorageError);
    expect(error.params).toMatchObject({ op: 'multipart' });
    const own = new BucketUnavailableError({ bucket: 'x', op: 'y' });
    expect(bucket.mapError(own)).toBe(own);
  });

  it('[3.4.5] checks ranges, link times, list prefixes and bodies before the storage', async () => {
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
      const error = await rejectionOf(promise);
      expect(error, field).toBeInstanceOf(BucketInputError);
      expect((error as BucketInputError).params['field']).toBe(field);
    }
  });

  it('[3.4.6] a stream cannot be written with canOverwrite: false', async () => {
    const { Readable } = await import('node:stream');
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    const error = await rejectionOf(
      bucket.put('a.txt', Readable.from(['x']), { canOverwrite: false }),
    );
    expect((error as DeveloperError).code).toBe('leyyo.bucket.stream-create-only');
  });

  it('[3.4.7] a list limit outside 1 to 1000 is corrected, not refused', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    await bucket.put('a.txt', 'a');
    await bucket.put('b.txt', 'b');
    expect((await bucket.list({ limit: 0 })).items).toHaveLength(1);
    expect((await bucket.list({ limit: 5000 })).items).toHaveLength(2);
  });

  it('[3.4.8] signs a link with the time of the bucket by default', async () => {
    const bucket = FakeBucket.create().configure({ name: 'files', linkTtlSeconds: 120 }).attach();
    await bucket.connect();
    const before = Math.floor(Date.now() / 1000);
    const url = new URL(await bucket.signUrl('a b/ç.txt'));
    expect(url.pathname).toBe('/a%20b/%C3%A7.txt');
    expect(Number(url.searchParams.get('expires')) - before).toBeGreaterThanOrEqual(119);
    expect(url.searchParams.get('method')).toBe('get');
  });

  it('[3.4.9] a list prefix with a . or .. segment is refused', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    for (const prefix of ['..', '../', 'a/../', 'a/..', './a', 'a/./b']) {
      const error = await rejectionOf(bucket.list({ prefix }));
      expect(error, prefix).toBeInstanceOf(BucketInputError);
      expect((error as BucketInputError).params).toMatchObject({
        field: 'prefix',
        reason: 'dot-segment',
      });
    }
    await bucket.put('..a/.b', 'x');
    expect((await bucket.list({ prefix: '..a/.b' })).items.map((i) => i.key)).toEqual(['..a/.b']);
  });

  it('[3.4.10] read buffers at most maxBytes, 64 MiB by default', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    await bucket.put('a.txt', 'abcdef');
    expect(new TextDecoder().decode(await bucket.read('a.txt', { maxBytes: 6 }))).toBe('abcdef');
    const error = await rejectionOf(bucket.read('a.txt', { maxBytes: 5 }));
    expect(error).toBeInstanceOf(BucketObjectTooLargeError);
    expect((error as BucketObjectTooLargeError).params).toMatchObject({ maxBytes: 5 });
    await bucket.put('big.bin', new Uint8Array(64 * 1024 * 1024 + 1));
    expect(await rejectionOf(bucket.read('big.bin'))).toBeInstanceOf(BucketObjectTooLargeError);
    const wrong = await rejectionOf(bucket.read('a.txt', { maxBytes: 0 }));
    expect((wrong as BucketInputError).params['field']).toBe('maxBytes');
  });

  it('[3.4.11] a put link binds a media type and a get link answers as an attachment', async () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    await bucket.connect();
    const put = new URL(await bucket.signUrl('a.html', { method: 'put' }));
    expect(put.searchParams.get('type')).toBe('application/octet-stream');
    const typed = new URL(
      await bucket.signUrl('a.png', { method: 'put', contentType: 'image/png' }),
    );
    expect(typed.searchParams.get('type')).toBe('image/png');
    const get = new URL(await bucket.signUrl('a.html'));
    expect(get.searchParams.get('disposition')).toBe('attachment');
    expect(get.searchParams.get('type')).toBeNull();
    const inline = new URL(await bucket.signUrl('a.png', { contentDisposition: 'inline' }));
    expect(inline.searchParams.get('disposition')).toBe('inline');
  });
  it('[3.4.12] a failure a driver reports itself becomes its class, with the bucket, the operation and the key', () => {
    const bucket = FakeBucket.create().configure(OPTIONS).attach();
    const reported = new BucketReportedError(BucketConflictError, 'The target exists');
    const error = bucket.mapError(reported, 'copy', 'a.txt');
    expect(error).toBeInstanceOf(BucketConflictError);
    expect(error.params).toMatchObject({ bucket: 'main', op: 'copy', key: 'a.txt' });
    expect(error.$causes).toContain(reported);
    const cause = fakeLibraryError('other', 'no such file');
    const wrapped = BucketReportedError.of(BucketObjectNotFoundError, 'Gone', cause);
    expect(wrapped.kind).toBe(BucketObjectNotFoundError);
    expect(bucket.mapError(wrapped, 'get')).toBeInstanceOf(BucketObjectNotFoundError);
  });
});

describe('[3.5] injection', () => {
  it('[3.5.1] injects a bucket by its name and by its class', () => {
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
    expect(service.main).toBe(main);
    expect(service.avatars).toBe(avatars);
    expect(service.typed).toBe(avatars);
    expect(codeOf(() => service.wrong)).toBe('leyyo.bucket.wrong-class');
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

  it('[3.6.1] keeps the prefix, sorts and groups under the delimiter', () => {
    const page = bucketPager.page(items, { prefix: 'p/', delimiter: '/', limit: 10 });
    expect(page.items.map((i) => i.key)).toEqual(['p/a', 'p/c']);
    expect(page.prefixes).toEqual(['p/b/']);
    expect(page.cursor).toBeUndefined();
  });

  it('[3.6.2] never splits a group between pages', () => {
    const first = bucketPager.page(items, { prefix: 'p/', delimiter: '/', limit: 2 });
    expect([...first.items.map((i) => i.key), ...first.prefixes]).toEqual(['p/a', 'p/b/']);
    const second = bucketPager.page(items, {
      prefix: 'p/',
      delimiter: '/',
      limit: 2,
      ...(first.cursor === undefined ? {} : { cursor: first.cursor }),
    });
    expect(second.items.map((i) => i.key)).toEqual(['p/c']);
    expect(second.cursor).toBeUndefined();
  });
});
