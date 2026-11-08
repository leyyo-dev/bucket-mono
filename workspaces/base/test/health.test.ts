import { afterEach, describe, expect, it } from 'vitest';
import { config } from '@leyyo/core';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import { BucketHost, bucketMetrics, buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';

afterEach(() => {
  buckets.$testReset();
  bucketMetrics.$testReset();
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
});
