import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { config, connections } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import {
  BucketAuthenticationError,
  BucketHost,
  BucketNotFoundError,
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
  it('[5.1.5] refused credentials, a missing bucket or a timeout fail that call only; the connection stays up', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeBucket.create('cache').configure({}).optional().attach();
    const host = new BucketHost();
    await host.connect();
    onTestFinished(() => host.close());
    const cases: [FakeLibraryError, unknown, number | undefined][] = [
      [fakeLibraryError('auth', 'AccessDenied'), BucketAuthenticationError, undefined],
      [fakeLibraryError('missing-bucket', 'NoSuchBucket'), BucketNotFoundError, undefined],
      [fakeLibraryError('timeout', 'RequestTimeout'), BucketTimeoutError, 504],
    ];
    for (const [error, cls, status] of cases) {
      cache.failWrite = error;
      const failure = await cache.put('a.txt', 'x').catch((e: unknown) => e);
      expect(failure, error.message).toBeInstanceOf(cls);
      expect(failure, error.message).not.toBeInstanceOf(BucketUnavailableError);
      expect((failure as BucketTimeoutError).params['$status'], error.message).toBe(status);
      expect(connections.find('bucket', 'cache')?.isUp, error.message).toBe(true);
    }
    await cache.put('a.txt', 'x');
  });
});
