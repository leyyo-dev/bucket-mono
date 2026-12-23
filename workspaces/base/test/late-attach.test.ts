import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  config,
  connections,
  Injectable,
  OnBootstrap,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { BucketHost, buckets, BucketUnavailableError } from '@leyyo/bucket';
import { FakeBucket, fakeLibraryError } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  buckets.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

/** What the application's bootstrap hook of a test does; set by the test before the start. */
const steps: { bootstrap: () => Promise<void> | void } = {
  bootstrap: () => undefined,
};

/** An application class whose bootstrap hook runs after `BucketHost` opened the connections. */
@Injectable()
class AppSetup {
  @OnBootstrap({ after: [BucketHost] })
  async attach(): Promise<void> {
    await steps.bootstrap();
  }
}

function load(env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source(env, 'env')] });
}

describe('buckets attached after the host took its list (record-39)', () => {
  test('[bucket-t336] a bucket attached in a bootstrap hook after the host has its health check and opens on its first call', async () => {
    const infra = testTool.infra();
    load();
    let late: FakeBucket | undefined;
    steps.bootstrap = () => {
      late = FakeBucket.create('late').configure({ eager: false }).attach();
    };
    const lifecycle = testTool.lifecycle([BucketHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.ok(late !== undefined);
      assert.equal(late.isConnected, false);
      assert.equal(connections.find('bucket', 'late')?.isIdle, true);
      assert.ok(infra.checks.has('bucket-late'));
      await late.ping();
      assert.equal(late.isConnected, true);
      assert.equal(late.opens, 1);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[bucket-t337] an eager bucket attached in a bootstrap hook that cannot open fails the start with BucketUnavailableError', async () => {
    load({ CONNECTIONS_START_TRIES: '1' });
    steps.bootstrap = () => {
      const late = FakeBucket.create('late').configure({ eager: true }).attach();
      late.failCheck = fakeLibraryError('network', 'down');
    };
    const lifecycle = testTool.lifecycle([BucketHost, AppSetup]);
    const error = (await testTool.rejectionOf(lifecycle.start())) as BaseError;
    testMatch.like(error.params, { target: 'BucketHost', member: 'connectLate' });
    assert.ok(error.$causes[0] instanceof BucketUnavailableError, String(error.$causes[0]));
    assert.equal(lifecycle.state, 'failed');
  });

  test('[bucket-t338] a bucket attached while the application runs opens on its first call and closes at shutdown', async () => {
    load();
    steps.bootstrap = () => undefined;
    const lifecycle = testTool.lifecycle([BucketHost, AppSetup]);
    await lifecycle.start();
    const late = FakeBucket.create('runtime').configure({ eager: false }).attach();
    try {
      await late.ping();
      assert.equal(late.isConnected, true);
      assert.equal(late.opens, 1);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
    assert.equal(late.shuts, 1);
    // The watch ended with the host: one attached after the shutdown is not opened.
    const after = FakeBucket.create('after').configure({ eager: true }).attach();
    await testTool.flush();
    assert.equal(after.opens, 0);
  });
});
