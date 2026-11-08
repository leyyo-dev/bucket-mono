import { afterEach, describe, expect, it } from 'vitest';
import { config } from '@leyyo/core';
import { MetricsService } from '@leyyo/app-infra';
import { bucketMetrics, buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';

afterEach(() => {
  bucketMetrics.$testReset();
  buckets.$testReset();
  config.$testReset();
});

describe('[7.1] metrics', () => {
  it('[7.1.1] operations are counted by result and timed, labelled by connection and op', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const service = new MetricsService();
    bucketMetrics.attach(service);
    bucketMetrics.attach(service);
    const bucket = BucketMemory.create('avatars').configure({}).attach();
    await bucket.connect();
    await bucket.put('users/u-42/photo.png', 'x', { metadata: { owner_id: 'u-42' } });
    await expect(
      bucket.put('users/u-42/photo.png', 'y', { canOverwrite: false }),
    ).rejects.toThrow();
    await expect(bucket.read('users/u-43/photo.png')).rejects.toThrow();
    await expect(bucket.put('bad//key', 'x')).rejects.toThrow();
    await bucket.exists('users/u-42/photo.png');
    await bucket.ping();
    const text = await service.render();
    for (const line of [
      'bucket_operations_total{connection="avatars",op="connect",result="ok"} 1',
      'bucket_operations_total{connection="avatars",op="put",result="ok"} 1',
      'bucket_operations_total{connection="avatars",op="put",result="conflict"} 1',
      'bucket_operations_total{connection="avatars",op="put",result="error"} 1',
      'bucket_operations_total{connection="avatars",op="get",result="not-found"} 1',
      'bucket_operations_total{connection="avatars",op="stat",result="ok"} 1',
      'bucket_operations_total{connection="avatars",op="ping",result="ok"} 1',
      'bucket_operation_duration_seconds_count{connection="avatars",op="put"} 3',
    ]) {
      expect(text).toContain(line);
    }
    // Never a key, a prefix or metadata (inf.4.3).
    expect(text).not.toContain('u-42');
    expect(text).not.toContain('photo');
    await bucket.close();
  });

  it('[7.1.2] nothing is measured before the metrics are attached', async () => {
    const bucket = BucketMemory.create('quiet').configure({}).attach();
    await bucket.connect();
    await bucket.ping();
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const service = new MetricsService();
    bucketMetrics.attach(service);
    expect(await service.render()).not.toContain('connection="quiet"');
    await bucket.close();
  });
});
