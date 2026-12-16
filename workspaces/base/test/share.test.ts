import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { DeveloperError, Logger } from '@leyyo/core';
import { buckets, BucketSetup, type BucketRoot, type BucketOptions } from '@leyyo/bucket';
import { FakeBucket } from './fake.ts';

/** A connection of a root driver: its name, options and `.native(...)`. */
class Root implements BucketRoot {
  readonly name: string;
  readonly $leyyo: { options(): object; readonly library: unknown };

  constructor(name: string, options: object, library?: unknown) {
    this.name = name;
    this.$leyyo = { options: () => options, library };
  }
}

/** Another root driver with the same options. */
class OtherRoot extends Root {}

/** A bucket that shows the share it would pick. */
class SharingBucket extends FakeBucket {
  static share(own: Root, attached: readonly Root[]): Root | undefined {
    const bucket = new BucketSetup<SharingBucket, BucketOptions>(
      'sharing',
      (settings, n, _library, hooks) => new SharingBucket(n, settings, hooks),
      undefined,
    )
      .configure({})
      .$leyyo.build();
    return bucket.shareOf(own, attached, 'legacy');
  }
}

const server = { host: 'files.example.com', port: 22, user: 'ada', password: 'secret' };

afterEach(() => {
  buckets.$testReset();
});

describe('shareOf (dsr.5.5)', () => {
  test('[bucket-t100] shares the attached connection with the same parameters, also one that names the process scope', () => {
    const attached = new Root('files', { ...server, timeoutMs: undefined });
    const other = new Root('reports', { ...server, user: 'bob' });
    assert.equal(SharingBucket.share(new Root('main', server), [other, attached]), attached);
    // `connectionScope: 'process'` is the default: named on one side only, still shared (sql-22).
    const named = new Root('named', { ...server, connectionScope: 'process' });
    assert.equal(SharingBucket.share(new Root('main', server), [other, named]), named);
    assert.equal(
      SharingBucket.share(new Root('main', { ...server, connectionScope: 'process' }), [attached]),
      attached,
    );
  });

  test('[bucket-t101] opens its own when the parameters, the native or the class differ', () => {
    const own = new Root('main', server, { keepaliveInterval: 1000 });
    const attached = [
      new Root('password', { ...server, password: 'other' }, { keepaliveInterval: 1000 }),
      new Root('native', server, { keepaliveInterval: 2000 }),
      new Root('bare', server),
      new OtherRoot('class', server, { keepaliveInterval: 1000 }),
    ];
    assert.equal(SharingBucket.share(own, attached), undefined);
    assert.equal(SharingBucket.share(own, []), undefined);
  });

  test('[bucket-t102] several matches stop the start, naming them but not the values', () => {
    const attached = [new Root('one', server), new Root('two', { ...server })];
    let error: unknown;
    try {
      SharingBucket.share(new Root('main', server), attached);
    } catch (e) {
      error = e;
    }
    assert.ok(error instanceof DeveloperError);
    testMatch.like(error, {
      code: 'leyyo.bucket.ambiguous-share',
      params: { connection: 'sharing', connections: ['one', 'two'] },
    });
    assert.ok(!JSON.stringify(error.params).includes('secret'));
  });

  test('[bucket-t313] a share is logged once, by the name of the connection, never with its values', () => {
    const info = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'info', unknown>, 'info', 'get').mockReturnValue(
      info,
    );
    const attached = new Root('files', server);
    assert.equal(SharingBucket.share(new Root('main', server), [attached]), attached);
    assert.equal(info.mock.calls.length, 1);
    testMatch.like(info.mock.calls[0]?.[1], { bucket: 'sharing', connection: 'files' });
    assert.ok(!JSON.stringify(info.mock.calls).includes('secret'));
    assert.ok(!JSON.stringify(info.mock.calls).includes('files.example.com'));
  });
});
