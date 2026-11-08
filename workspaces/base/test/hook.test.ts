import { afterEach, describe, expect, it } from 'vitest';
import { sourceHooks, type HookTransport, type SourceClosed, type SourceOpened } from '@leyyo/core';
import { buckets, type BucketOptions } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';

/** Waits until the hooks' calls, which are not awaited, ran. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A transport that keeps what it is sent. */
function fakeTransport(sent: { channel: string; data: object }[]): HookTransport {
  return {
    send: (channel, data) => {
      sent.push({ channel, data });
      return Promise.resolve();
    },
    request: () => Promise.reject(new Error('no request')),
    consume: () => Promise.resolve(() => Promise.resolve()),
  };
}

afterEach(() => {
  buckets.$testReset();
  sourceHooks.$testReset();
});

describe('[9.1] hooks (docs/hooks.md)', () => {
  it('[9.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const sent: { channel: string; data: object }[] = [];
    buckets.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    buckets.hook(fakeTransport(sent));
    const db = BucketMemory.create('avatars').configure({ prefix: 'tenants/acme' }).attach();
    await db.connect();
    await settle();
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
    await settle();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ area: 'bucket', tech: 'memory', name: 'avatars' });
    expect(closed[0]?.openMs).toBeGreaterThanOrEqual(0);
    expect(sent.map((s) => s.channel)).toEqual(['bucket.opened', 'bucket.closed']);
    expect(sent[0]?.data).toEqual(opened[0]);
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
    await settle();
    expect(reads).toBe(0);
    buckets.hook({});
    await db.connect();
    await settle();
    expect(reads).toBeGreaterThan(0);
  });

  it('[9.1.3] a failing hook does not fail connect or close', async () => {
    buckets.hook({
      opened: () => {
        throw new Error('sync');
      },
      closed: () => Promise.reject(new Error('down')),
    });
    buckets.hook({ opened: () => Promise.reject(new Error('down')) });
    const db = BucketMemory.create().configure({}).attach();
    await expect(db.connect()).resolves.toBeUndefined();
    expect(db.isConnected).toBe(true);
    await expect(db.close()).resolves.toBeUndefined();
    await settle();
  });

  it('[9.1.4] $testReset forgets the hooks', async () => {
    const opened: SourceOpened[] = [];
    buckets.hook({ opened: (e) => void opened.push(e) });
    buckets.$testReset();
    const db = BucketMemory.create().configure({}).attach();
    await db.connect();
    await settle();
    expect(opened).toHaveLength(0);
  });

  it('[9.1.5] a connection with its own hook sends only to it, not to the area', async () => {
    const own: string[] = [];
    const area: string[] = [];
    buckets.hook({ opened: (e) => void area.push(e.name) });
    const db = BucketMemory.create('events')
      .configure({})
      .hook({ opened: (e) => void own.push(e.name), closed: (e) => void own.push(`-${e.name}`) })
      .attach();
    await db.connect();
    await db.close();
    await settle();
    expect(own).toEqual(['events', '-events']);
    expect(area).toEqual([]);
  });

  it('[9.1.6] another connection without its own hook still sends to the area', async () => {
    const own: string[] = [];
    const area: string[] = [];
    buckets.hook({ opened: (e) => void area.push(e.name) });
    const events = BucketMemory.create('events')
      .configure({})
      .hook({ opened: (e) => void own.push(e.name) })
      .attach();
    const reports = BucketMemory.create('reports').configure({}).attach();
    await events.connect();
    await reports.connect();
    await settle();
    expect(own).toEqual(['events']);
    expect(area).toEqual(['reports']);
    await events.close();
    await reports.close();
  });

  it('[9.1.7] an area hook with override takes the events of a connection with its own hook', async () => {
    const own: string[] = [];
    const area: string[] = [];
    const sent: { channel: string; data: object }[] = [];
    buckets.hook({ opened: (e) => void area.push(e.name) }, { override: true });
    const db = BucketMemory.create('events')
      .configure({})
      .hook({ opened: (e) => void own.push(e.name) })
      .hook(fakeTransport(sent))
      .attach();
    await db.connect();
    await settle();
    expect(area).toEqual(['events']);
    expect(own).toEqual([]);
    expect(sent).toEqual([]);
    await db.close();
  });

  it('[9.1.8] a hook of every data source reaches a bucket connection', async () => {
    const opened: SourceOpened[] = [];
    sourceHooks.hook({ opened: (e) => void opened.push(e) });
    const db = BucketMemory.create('events').configure({}).attach();
    await db.connect();
    await settle();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ area: 'bucket', tech: 'memory', name: 'events' });
    await db.close();
  });

  it('[9.1.9] .hook(...) after .attach() is refused', () => {
    const setup = BucketMemory.create('events').configure({});
    setup.attach();
    expect(() => setup.hook({})).toThrow(/already attached/);
  });
});
