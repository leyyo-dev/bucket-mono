import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { sourceHooks, type SourceClosed, type SourceOpened } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets, type BucketOptions } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';

afterEach(() => {
  buckets.$testReset();
  sourceHooks.$testReset();
});

describe('hooks (docs/hooks.md)', () => {
  test('[bucket-t95] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const transport = testTool.transport();
    buckets.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    buckets.hook(transport);
    const db = BucketMemory.create('avatars').configure({ prefix: 'tenants/acme' }).attach();
    await db.connect();
    await testTool.settle();
    assert.equal(opened.length, 1);
    testMatch.like(opened[0], {
      area: 'bucket',
      tech: 'memory',
      name: 'avatars',
      given: 'options',
      fields: { prefix: 'tenants/acme' },
      omitted: [],
      hasNative: false,
    });
    assert.equal(opened[0]?.sharedWith, undefined);
    assert.equal(Number.isNaN(Date.parse(opened[0]?.openedAt ?? '')), false);
    await db.close();
    await testTool.settle();
    assert.equal(closed.length, 1);
    testMatch.like(closed[0], { area: 'bucket', tech: 'memory', name: 'avatars' });
    assert.ok((closed[0]?.openMs ?? NaN) >= 0);
    testMatch.same(
      transport.sent.map((s) => s.channel),
      ['bucket.opened', 'bucket.closed'],
    );
    testMatch.same(transport.sent[0]?.data, opened[0]);
  });

  test('[bucket-t96] without a hook nothing is built', async () => {
    let reads = 0;
    // A field only the hook's event reads, counting its reads.
    const probe = {
      get probe(): string {
        reads += 1;
        return 'probe';
      },
    };
    const db = BucketMemory.create()
      .configure(probe as BucketOptions)
      .attach();
    await db.connect();
    await db.close();
    await testTool.settle();
    testMatch.same(reads, 0);
    buckets.hook({});
    await db.connect();
    await testTool.settle();
    assert.ok(reads > 0);
  });

  test('[bucket-t311] a hook that never settles holds neither connect nor close', async () => {
    let calls = 0;
    const pending = (): Promise<void> => {
      calls += 1;
      return new Promise<void>(() => undefined);
    };
    buckets.hook({ opened: pending, closed: pending });
    const bucket = BucketMemory.create('slow').configure({}).attach();
    await bucket.connect();
    assert.equal(bucket.isConnected, true);
    await bucket.close();
    await testTool.settle();
    assert.equal(calls, 2);
  });
});
