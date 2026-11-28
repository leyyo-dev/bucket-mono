import { Readable } from 'node:stream';
import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { HookSet } from '@leyyo/core';
import { config, connections, testResets } from '@leyyo/core';
import { testTool, type RecordingInfra } from '@leyyo/core/testing';
import {
  BucketHost,
  buckets,
  BucketSetup,
  BucketUnavailableError,
  type BucketHook,
  type BucketRead,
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
  ): Promise<BucketRead> {
    const object = await super.readObject(native, key, range);
    const body = Readable.from(
      (async function* () {
        yield Buffer.from('half');
        await testTool.settle(5);
        throw fakeLibraryError('network', 'ECONNRESET');
      })(),
    );
    return { info: object.info, body: Readable.toWeb(body) as ReadableStream<Uint8Array> };
  }
}

afterEach(async () => {
  buckets.$testReset();
  connections.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

/** How many measurements of `metric` carry these labels. */
function countOf(
  infra: RecordingInfra,
  metric: string,
  labels: Readonly<Record<string, string>>,
): number {
  const calls = infra.metrics.get(metric)?.calls ?? [];
  return calls.filter((c) => Object.entries(labels).every(([k, v]) => c.labels[k] === v)).length;
}

/** The labels of every measurement of the recorder, as one string. */
function labelsOf(infra: RecordingInfra): string {
  return JSON.stringify([...infra.metrics.values()].flatMap((m) => m.calls.map((c) => c.labels)));
}

describe('metrics', () => {
  test('[bucket-t97] operations are counted by result and timed, labelled by connection and op', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    const bucket = BucketMemory.create('avatars').configure({}).attach();
    await bucket.connect();
    await bucket.put('users/u-42/photo.png', 'x', { metadata: { owner_id: 'u-42' } });
    await assert.rejects(bucket.put('users/u-42/photo.png', 'y', { canOverwrite: false }));
    await assert.rejects(bucket.read('users/u-43/photo.png'));
    await assert.rejects(bucket.put('bad//key', 'x'));
    await bucket.exists('users/u-42/photo.png');
    await bucket.ping();
    const ops = 'bucket_operations_total';
    for (const [op, result] of [
      ['connect', 'ok'],
      ['put', 'ok'],
      ['put', 'conflict'],
      ['put', 'error'],
      ['get', 'not-found'],
      ['stat', 'ok'],
      ['ping', 'ok'],
    ] as const) {
      assert.equal(countOf(infra, ops, { connection: 'avatars', op, result }), 1);
    }
    assert.equal(
      countOf(infra, 'bucket_operation_duration_seconds', { connection: 'avatars', op: 'put' }),
      3,
    );
    // Never a key, a prefix or metadata (inf.4.3).
    assert.ok(!labelsOf(infra).includes('u-42'));
    assert.ok(!labelsOf(infra).includes('photo'));
    await bucket.close();
  });
});

describe('get', () => {
  test('[bucket-t98] a body that breaks halfway counts as a failed get and reaches the health of the connection', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    const bucket = BreakingBucket.create('downloads').configure({}).optional().attach();
    const host = new BucketHost();
    await host.connect();
    onTestFinished(() => host.close());
    await bucket.put('a.bin', 'whole body');
    const object = await bucket.get('a.bin');
    // Nothing is recorded while the body is still being read.
    assert.equal(countOf(infra, 'bucket_operations_total', { op: 'get' }), 0);
    const failure = await object
      .nodeStream()
      .toArray()
      .catch((e: unknown) => e);
    assert.ok(failure instanceof BucketUnavailableError);
    const ops = 'bucket_operations_total';
    assert.equal(countOf(infra, ops, { connection: 'downloads', op: 'get', result: 'error' }), 1);
    assert.equal(countOf(infra, ops, { op: 'get', result: 'ok' }), 0);
    assert.equal(connections.find('bucket', 'downloads')?.isUp, false);
  });

  test('[bucket-t99] a body read to the end, or left early by the caller, counts as a done get', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    const bucket = BucketMemory.create('reads').configure({}).attach();
    await bucket.connect();
    await bucket.put('a.txt', 'x'.repeat(10));
    const whole = await bucket.get('a.txt');
    assert.equal(
      Buffer.concat((await whole.nodeStream().toArray()) as Buffer[]).toString(),
      'x'.repeat(10),
    );
    const left = await bucket.get('a.txt');
    await left.body.cancel();
    await testTool.settle(5);
    assert.equal(
      countOf(infra, 'bucket_operations_total', { connection: 'reads', op: 'get', result: 'ok' }),
      2,
    );
    await bucket.close();
  });
});
