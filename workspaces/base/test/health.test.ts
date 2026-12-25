import { Readable } from 'node:stream';
import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  connections,
  ContentTooLargeError,
  TooManyRequestsError,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketHost,
  BucketInputError,
  BucketNotFoundError,
  BucketQuotaError,
  BucketReportedError,
  buckets,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { FakeBucket, fakeLibraryError, type FakeLibraryError } from './fake.ts';

afterEach(async () => {
  vi.useRealTimers();
  connections.$testReset();
  buckets.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('health checks', () => {
  test('[bucket-t92] refused credentials, a missing bucket or a timeout fail that call only; the connection stays up', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeBucket.create('cache').configure({}).optional().attach();
    const host = new BucketHost();
    await host.connect();
    onTestFinished(() => host.close());
    const cases: [
      FakeLibraryError,
      abstract new (...args: never[]) => object,
      number | undefined,
    ][] = [
      [fakeLibraryError('auth', 'AccessDenied'), BucketAuthenticationError, undefined],
      [fakeLibraryError('missing-bucket', 'NoSuchBucket'), BucketNotFoundError, undefined],
      [fakeLibraryError('timeout', 'RequestTimeout'), BucketTimeoutError, 504],
    ];
    for (const [error, cls, status] of cases) {
      cache.failWrite = error;
      const failure = await cache.put('a.txt', 'x').catch((e: unknown) => e);
      assert.ok(failure instanceof cls, error.message);
      assert.ok(!(failure instanceof BucketUnavailableError), error.message);
      assert.equal((failure as BucketTimeoutError).params['$status'], status, error.message);
      assert.equal(connections.find('bucket', 'cache')?.isUp, true, error.message);
    }
    await cache.put('a.txt', 'x');
  });

  test('[bucket-t93] throttling is BucketQuotaError (429, 2026-11-15); it fails that call only', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeBucket.create('cache').configure({}).optional().attach();
    const host = new BucketHost();
    await host.connect();
    onTestFinished(() => host.close());
    cache.failWrite = fakeLibraryError('quota', 'SlowDown');
    const failure = await cache.put('a.txt', 'x').catch((e: unknown) => e);
    assert.ok(failure instanceof BucketQuotaError);
    assert.ok(failure instanceof TooManyRequestsError);
    assert.ok(!(failure instanceof BucketUnavailableError));
    assert.equal(failure.params['$status'], 429);
    assert.equal(connections.find('bucket', 'cache')?.isUp, true);
    await cache.put('a.txt', 'x');
  });

  test('[bucket-t94] a driver may report throttling as BucketQuotaError', () => {
    const bucket = FakeBucket.create('reported').configure({}).attach();
    const reported = BucketReportedError.of(BucketQuotaError, 'throttled', new Error('SlowDown'));
    assert.ok(bucket.mapError(reported, 'put', 'a.txt') instanceof BucketQuotaError);
  });

  test('[bucket-t361] a source stream that fails is BucketInputError; the connection stays up', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeBucket.create('cache').configure({}).optional().attach();
    const host = new BucketHost();
    await host.connect();
    onTestFinished(() => host.close());
    // A client that aborts its upload: the driver's library passes on the socket's own error,
    // which its table reads as a lost storage. The fake maps this one so.
    const reset = fakeLibraryError('network', 'ECONNRESET');
    const down = new BucketUnavailableError({ connection: 'other' });
    async function* failing(e: Error): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(3);
      await Promise.reject(e);
    }
    const sources: [Error, () => Parameters<typeof cache.put>[1]][] = [
      [reset, () => Readable.from(failing(reset))],
      [reset, () => failing(reset)],
      [reset, () => Readable.toWeb(Readable.from(failing(reset))) as ReadableStream<Uint8Array>],
      // The body of another bucket whose connection broke is not a failure of this one.
      [down, () => failing(down)],
    ];
    for (const [cause, body] of sources) {
      const failure = await testTool.rejectionOf(cache.put('a.txt', body()));
      assert.ok(failure instanceof BucketInputError);
      testMatch.like(failure.params, { field: 'body', reason: 'source-failed', key: 'a.txt' });
      assert.ok(failure.$causes.includes(cause));
      assert.equal(connections.find('bucket', 'cache')?.isUp, true);
    }
    // An error of the application (its own limit on the body) reaches the caller as it is.
    const own = new ContentTooLargeError({ maxBytes: 2 });
    assert.equal(await testTool.rejectionOf(cache.put('a.txt', failing(own))), own);
  });
});
