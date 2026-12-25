import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  connections,
  DeveloperError,
  ServiceUnavailableError,
  testResets,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { BucketHost, buckets, BucketUnavailableError } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { FakeBucket, fakeLibraryError } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  buckets.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

/** Starts a host over the attached connections and closes it when the test ends. */
const start = async (): Promise<BucketHost> => {
  const host = new BucketHost();
  onTestFinished(() => host.close());
  await host.connect();
  return host;
};

describe('when a bucket connection opens (dsr.3.8)', () => {
  test('[bucket-t279] the config of a connection that opens later is still checked at start', async () => {
    config.load({ sources: [testTool.source()] });
    // A wrong config of a connection that opens later stops the start.
    FakeBucket.create('wrong').configure({ eager: false, linkTtlSeconds: 0 }).attach();
    const failure = await new BucketHost().connect().catch((e: unknown) => e);
    assert.ok(failure instanceof DeveloperError);
    assert.equal(failure.params['option'], 'linkTtlSeconds');
  });

  test('[bucket-t280] eager, BUCKET_EAGER (it wins), the memory bucket (eager by default) and shouldCreate open at start', async () => {
    config.load({ sources: [testTool.source()] });
    const own = FakeBucket.create('own').configure({ eager: true }).attach();
    const lazy = FakeBucket.create('lazy').configure({ eager: false }).attach();
    const memory = BucketMemory.create('memory').configure({}).attach();
    const memoryLazy = BucketMemory.create('memory-lazy').configure({ eager: false }).attach();
    await start();
    assert.equal(own.isConnected, true);
    assert.equal(lazy.isConnected, false);
    assert.equal(memory.isConnected, true);
    assert.equal(memoryLazy.isConnected, false);

    // BUCKET_EAGER=true opens every connection, also one that says eager: false.
    connections.$testReset();
    buckets.$testReset();
    config.$testReset();
    config.load({ sources: [testTool.source({ BUCKET_EAGER: 'true' })] });
    const forced = FakeBucket.create('forced').configure({ eager: false }).attach();
    await start();
    assert.equal(forced.isConnected, true);

    // BUCKET_EAGER=false leaves every one for its first call, the memory bucket too, but a
    // connection that must create its bucket opens at start.
    connections.$testReset();
    buckets.$testReset();
    config.$testReset();
    config.load({ sources: [testTool.source({ BUCKET_EAGER: 'false' })] });
    const held = FakeBucket.create('held').configure({ eager: true }).attach();
    const heldMemory = BucketMemory.create('held-memory').configure({}).attach();
    const created = FakeBucket.create('created').configure({ shouldCreate: true }).attach();
    await start();
    assert.equal(held.isConnected, false);
    assert.equal(heldMemory.isConnected, false);
    assert.equal(created.isConnected, true);
    assert.equal(created.opens, 1);
  });

  test('[bucket-t285] a lazy optional bucket whose first open fails is marked down and retried in the background', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeBucket.create('cache').configure({ eager: false }).optional().attach();
    await start();
    assert.equal(cache.opens, 0);

    // Optional: the first call fails as unavailable and marks it down; the next fails at once,
    // without an open; the background retry opens it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    cache.failCheck = fakeLibraryError('network', 'refused');
    const down = await testTool.rejectionOf(cache.put('b.txt', 'x'));
    assert.ok(down instanceof BucketUnavailableError);
    assert.equal(connections.find('bucket', 'cache')?.isUp, false);
    assert.equal(cache.opens, 1);
    const fast = await testTool.rejectionOf(cache.put('b.txt', 'x'));
    assert.ok(fast instanceof BucketUnavailableError);
    assert.equal(cache.opens, 1);
    cache.failCheck = undefined;
    await vi.advanceTimersByTimeAsync(2_000);
    assert.equal(cache.opens, 2);
    assert.equal(cache.isConnected, true);
    assert.equal(connections.find('bucket', 'cache')?.isUp, true);
    await cache.put('b.txt', 'x');
    assert.equal(await cache.exists('b.txt'), true);
  });
});

describe('an aborted open', () => {
  test('[bucket-t359] an open its caller aborts fails at once, so the next connect opens again; the late client is closed', async () => {
    const bucket = FakeBucket.create('aborted').configure({}).attach();
    let release = (): void => undefined;
    bucket.openGate = new Promise((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const connecting = bucket.connect(controller.signal);
    // The open is on its way.
    await new Promise((resolve) => setTimeout(resolve, 1));
    controller.abort();
    await assert.rejects(connecting, BucketUnavailableError);
    bucket.openGate = undefined;
    // Aborted before it begins: nothing is opened.
    await assert.rejects(bucket.connect(controller.signal), BucketUnavailableError);
    assert.equal(bucket.opens, 1);
    await bucket.connect(new AbortController().signal);
    const live = bucket.native;
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(bucket.native, live);
    assert.equal(bucket.opens, 2);
    assert.equal(bucket.shuts, 1);
    await bucket.close();
  });

  test('[bucket-t360] a first open past the deadline of @leyyo/core is given up, and the next call opens again', async () => {
    config.load({ sources: [testTool.source({ CONNECTIONS_OPEN_TIMEOUT_MS: '30' })] });
    const bucket = FakeBucket.create('hung').configure({ eager: false }).attach();
    await start();
    bucket.openGate = new Promise(() => undefined);
    await assert.rejects(bucket.put('a.txt', 'x'), ServiceUnavailableError);
    bucket.openGate = undefined;
    // Before the abort reached the driver, this call waited on the hung open and failed too.
    await bucket.put('a.txt', 'x');
    assert.equal(bucket.opens, 2);
  });
});
