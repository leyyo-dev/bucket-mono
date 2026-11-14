import { afterEach, describe, expect, it } from 'vitest';
import { sourceHooks, type SourceClosed, type SourceOpened } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { buckets, type BucketOptions } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';

afterEach(() => {
  buckets.$testReset();
  sourceHooks.$testReset();
});

describe('[9.1] hooks (docs/hooks.md)', () => {
  it('[9.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const transport = testTool.transport();
    buckets.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    buckets.hook(transport);
    const db = BucketMemory.create('avatars').configure({ prefix: 'tenants/acme' }).attach();
    await db.connect();
    await testTool.settle();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      area: 'bucket',
      tech: 'memory',
      name: 'avatars',
      given: 'options',
      fields: { prefix: 'tenants/acme' },
      omitted: [],
      hasNative: false,
    });
    expect(opened[0]?.sharedWith).toBeUndefined();
    expect(Number.isNaN(Date.parse(opened[0]?.openedAt ?? ''))).toBe(false);
    await db.close();
    await testTool.settle();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ area: 'bucket', tech: 'memory', name: 'avatars' });
    expect(closed[0]?.openMs).toBeGreaterThanOrEqual(0);
    expect(transport.sent.map((s) => s.channel)).toEqual(['bucket.opened', 'bucket.closed']);
    expect(transport.sent[0]?.data).toEqual(opened[0]);
  });

  it('[9.1.2] without a hook nothing is built', async () => {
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
    expect(reads).toBe(0);
    buckets.hook({});
    await db.connect();
    await testTool.settle();
    expect(reads).toBeGreaterThan(0);
  });
});
