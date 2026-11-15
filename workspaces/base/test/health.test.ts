import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, TooManyRequestsError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import {
  BucketAuthenticationError,
  BucketHost,
  BucketNotFoundError,
  BucketQuotaError,
  BucketReportedError,
  buckets,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { FakeBucket, fakeLibraryError, type FakeLibraryError } from './fake.ts';

afterEach(() => {
  vi.useRealTimers();
  connections.$testReset();
  buckets.$testReset();
  health.$testReset();
  config.$testReset();
});

describe('[5.1] health checks', () => {
  test('[5.1.5] refused credentials, a missing bucket or a timeout fail that call only; the connection stays up', async () => {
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

  test('[5.1.6] throttling is BucketQuotaError (429, 2026-11-15); it fails that call only', async () => {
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

  test('[5.1.7] a driver may report throttling as BucketQuotaError', () => {
    const bucket = FakeBucket.create('reported').configure({}).attach();
    const reported = BucketReportedError.of(BucketQuotaError, 'throttled', new Error('SlowDown'));
    assert.ok(bucket.mapError(reported, 'put', 'a.txt') instanceof BucketQuotaError);
  });
});
