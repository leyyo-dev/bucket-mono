import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, DeveloperError, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { BucketHost, buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { FakeBucket } from './fake.ts';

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
  test('[bucket-t279] a connection opens on its first call, concurrent first calls share one open; its config is still checked at start', async () => {
    config.load({ sources: [testTool.source()] });
    // The fake bucket is a memory bucket, eager by default.
    const files = FakeBucket.create('files').configure({ eager: false }).attach();
    assert.equal(files.direction, 'outbound');
    let release = (): void => undefined;
    files.openGate = new Promise((resolve) => {
      release = resolve;
    });
    await start();
    // Read and checked, but not opened: no library loaded, no connect made.
    assert.equal(files.opens, 0);
    assert.equal(files.isConnected, false);
    assert.equal(connections.find('bucket', 'files')?.isIdle, true);
    const first = files.put('a.txt', 'x');
    const second = files.exists('a.txt');
    release();
    await Promise.all([first, second]);
    assert.equal(files.opens, 1);
    assert.equal(files.isConnected, true);
    assert.equal(await files.exists('a.txt'), true);
    assert.equal(connections.find('bucket', 'files')?.isIdle, false);

    // A wrong config of a connection that opens later still stops the start.
    connections.$testReset();
    buckets.$testReset();
    FakeBucket.create('wrong').configure({ linkTtlSeconds: 0 }).attach();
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
});
