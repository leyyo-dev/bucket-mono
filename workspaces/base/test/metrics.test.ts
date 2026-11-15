import { Readable } from 'node:stream';
import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { HookSet } from '@leyyo/core';
import { config, connections } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/app-infra';
import { health, MetricsService } from '@leyyo/app-infra';
import {
  BucketHost,
  bucketMetrics,
  buckets,
  BucketSetup,
  BucketUnavailableError,
  type BucketHook,
  type BucketObject,
  type BucketOptions,
  type BucketRange,
  type BucketSettings,
} from '@leyyo/bucket';
import { BucketMemory, type MemoryObjects } from '@leyyo/bucket/testing';
import { FakeBucket, fakeLibraryError } from './fake.ts';

/** A fake bucket whose bodies break after the first chunk, as a dropped download does. */
class BreakingBucket extends FakeBucket {
  static override create(name?: string): BucketSetup<FakeBucket, BucketOptions> {
    return new BucketSetup<FakeBucket, BucketOptions>(
      name,
      (settings, n, _library, hooks) => new BreakingBucket(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: BucketSettings<BucketOptions, BucketOptions>,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(name, settings, hooks);
  }

  protected override async readObject(
    native: MemoryObjects,
    key: string,
    range?: BucketRange,
  ): Promise<BucketObject> {
    const object = await super.readObject(native, key, range);
    const body = Readable.from(
      (async function* () {
        yield Buffer.from('half');
        await testTool.settle(5);
        throw fakeLibraryError('network', 'ECONNRESET');
      })(),
    );
    return { info: object.info, body };
  }
}

afterEach(() => {
  bucketMetrics.$testReset();
  buckets.$testReset();
  connections.$testReset();
  health.$testReset();
  config.$testReset();
});

describe('[7.1] metrics', () => {
  test('[7.1.1] operations are counted by result and timed, labelled by connection and op', async () => {
    config.load({ sources: [testTool.source()] });
    const service = new MetricsService();
    bucketMetrics.attach(service);
    bucketMetrics.attach(service);
    const bucket = BucketMemory.create('avatars').configure({}).attach();
    await bucket.connect();
    await bucket.put('users/u-42/photo.png', 'x', { metadata: { owner_id: 'u-42' } });
    await assert.rejects(bucket.put('users/u-42/photo.png', 'y', { canOverwrite: false }));
    await assert.rejects(bucket.read('users/u-43/photo.png'));
    await assert.rejects(bucket.put('bad//key', 'x'));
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
      assert.ok(text.includes(line));
    }
    // Never a key, a prefix or metadata (inf.4.3).
    assert.ok(!text.includes('u-42'));
    assert.ok(!text.includes('photo'));
    await bucket.close();
  });
});

describe('[7.2] get', () => {
  test('[7.2.1] a body that breaks halfway counts as a failed get and reaches the health of the connection', async () => {
    config.load({ sources: [testTool.source()] });
    const service = new MetricsService();
    bucketMetrics.attach(service);
    const bucket = BreakingBucket.create('downloads').configure({}).optional().attach();
    const host = new BucketHost();
    await host.connect();
    onTestFinished(() => host.close());
    await bucket.put('a.bin', 'whole body');
    const object = await bucket.get('a.bin');
    // Nothing is recorded while the body is still being read.
    assert.ok(!(await service.render()).includes('op="get"'));
    const failure = await object.body.toArray().catch((e: unknown) => e);
    assert.ok(failure instanceof BucketUnavailableError);
    const text = await service.render();
    assert.ok(
      text.includes('bucket_operations_total{connection="downloads",op="get",result="error"} 1'),
    );
    assert.ok(!text.includes('op="get",result="ok"'));
    assert.equal(connections.find('bucket', 'downloads')?.isUp, false);
  });

  test('[7.2.2] a body read to the end, or left early by the caller, counts as a done get', async () => {
    config.load({ sources: [testTool.source()] });
    const service = new MetricsService();
    bucketMetrics.attach(service);
    const bucket = BucketMemory.create('reads').configure({}).attach();
    await bucket.connect();
    await bucket.put('a.txt', 'x'.repeat(10));
    const whole = await bucket.get('a.txt');
    assert.equal(
      Buffer.concat((await whole.body.toArray()) as Buffer[]).toString(),
      'x'.repeat(10),
    );
    const left = await bucket.get('a.txt');
    left.body.destroy();
    await testTool.settle(5);
    assert.ok(
      (await service.render()).includes(
        'bucket_operations_total{connection="reads",op="get",result="ok"} 2',
      ),
    );
    await bucket.close();
  });
});
