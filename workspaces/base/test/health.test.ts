import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, connections, Injectable } from '@leyyo/core';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import {
  BucketHost,
  buckets,
  BucketUnavailableError,
  InjectBucket,
  type BucketBase,
} from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { FakeBucket, FakeLibraryError } from './fake.ts';

afterEach(() => {
  vi.useRealTimers();
  connections.$testReset();
  buckets.$testReset();
  health.$testReset();
  config.$testReset();
});

describe('[5.1] health checks', () => {
  it('[5.1.1] every bucket gets a non-critical check once @leyyo/app-infra is loaded', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    BucketMemory.create('avatars').configure({}).attach();
    const host = new BucketHost();
    await host.connect();
    expect((await health.check()).components['bucket-avatars']).toMatchObject({
      status: 'UP',
      critical: false,
    });
    await host.close();
  });

  it('[5.1.2] an optional connection that cannot open lets the start go on, fails fast and comes back', async () => {
    vi.useFakeTimers();
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const cache = FakeBucket.create('cache').configure({}).optional().attach();
    cache.failCheck = new FakeLibraryError('network', 'refused');
    const host = new BucketHost();
    await host.connect();
    expect((await health.check()).components['bucket-cache']).toMatchObject({
      status: 'DOWN',
      critical: false,
      required: false,
    });
    await expect(cache.put('a.txt', 'x')).rejects.toBeInstanceOf(BucketUnavailableError);
    cache.failCheck = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    expect(connections.find('bucket', 'cache')?.isUp).toBe(true);
    await cache.put('a.txt', 'x');
    await host.close();
  });

  it('[5.1.3] a required connection that cannot open stops the start', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const main = FakeBucket.create('main').configure({}).attach();
    main.failCheck = new FakeLibraryError('network', 'refused');
    await expect(new BucketHost().connect()).rejects.toBeInstanceOf(BucketUnavailableError);
  });

  it('[5.1.4] the classes that inject a connection are its users', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    BucketMemory.create('documents').configure({}).attach();
    @Injectable()
    class DocumentRepo {
      @InjectBucket('documents') accessor bucket!: BucketBase;
    }
    const host = new BucketHost();
    await host.connect();
    expect(new DocumentRepo().bucket.name).toBe('documents');
    expect((await health.check()).components['bucket-documents']).toMatchObject({
      required: true,
      usedBy: ['DocumentRepo'],
    });
    await host.close();
  });
});
