import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, config, connections, Field, testResets, type HookSet } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketConnectionScopeItems,
  BucketHost,
  BucketSetup,
  buckets,
  type BucketConnectionScope,
  type BucketHook,
  type BucketOptions,
  type BucketSettings,
} from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

afterEach(async () => {
  connections.$testReset();
  buckets.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

@Config('bucket.test.ScopedMemoryConfig', { prefix: 'BUCKET_SCOPED_MEMORY', onDemand: true })
class ScopedMemoryConfig implements BucketOptions {
  @Field('leyyo.core.PlainText')
  prefix!: string;
}

/**
 * A memory bucket with a config whose options ask for a client per request, as a driver that turns
 * its config's values (`toOptions`) might.
 */
class ScopedMemory extends BucketMemory {
  static scoped(name?: string): BucketSetup<ScopedMemory, BucketOptions, ScopedMemoryConfig> {
    return new BucketSetup<ScopedMemory, BucketOptions, ScopedMemoryConfig>(
      name,
      (settings, n, _library, hooks) => new ScopedMemory(n, settings, hooks),
      ScopedMemoryConfig,
    );
  }

  protected constructor(
    name: string,
    settings: BucketSettings<BucketOptions, ScopedMemoryConfig>,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(name, settings, hooks);
  }

  protected override toOptions(values: BucketOptions): BucketOptions {
    return { prefix: values.prefix, connectionScope: 'request' };
  }
}

/** A memory bucket that opens a client per request, as an edge driver would. */
class EdgeMemory extends BucketMemory {
  static edge(name?: string): BucketSetup<EdgeMemory, BucketOptions> {
    return new BucketSetup<EdgeMemory, BucketOptions>(
      name,
      (settings, n, _library, hooks) => new EdgeMemory(n, settings, hooks),
      undefined,
    );
  }

  protected override get connectionScopes(): readonly BucketConnectionScope[] {
    return ['process', 'request'];
  }
}

/** An edge memory bucket whose config asks for a client per request and for creating its bucket. */
class CreatingEdgeMemory extends EdgeMemory {
  static creating(
    name?: string,
  ): BucketSetup<CreatingEdgeMemory, BucketOptions, ScopedMemoryConfig> {
    return new BucketSetup<CreatingEdgeMemory, BucketOptions, ScopedMemoryConfig>(
      name,
      (settings, n, _library, hooks) => new CreatingEdgeMemory(n, settings, hooks),
      ScopedMemoryConfig,
    );
  }

  protected constructor(
    name: string,
    settings: BucketSettings<BucketOptions, ScopedMemoryConfig>,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super(name, settings, hooks);
  }

  protected override toOptions(values: BucketOptions): BucketOptions {
    return { prefix: values.prefix, connectionScope: 'request', shouldCreate: true };
  }
}

describe('connection scope', () => {
  test('[bucket-t292] a connection runs for the process; a driver without request refuses it at attach, or at start from a config; the lazy open stays', async () => {
    config.load({ sources: [testTool.source()] });
    const main = BucketMemory.create('main').configure({}).attach();
    const given = BucketMemory.create('given')
      .configure({ connectionScope: 'process', eager: false })
      .attach();
    assert.equal(main.connectionScope, 'process');
    assert.equal(given.connectionScope, 'process');
    // The scope does not change when a connection opens (dsr.3.8): read at start, opened on use.
    const host = new BucketHost();
    await host.connect();
    assert.equal(main.isConnected, true);
    assert.equal(given.isConnected, false);
    await given.ping();
    assert.equal(given.isConnected, true);
    await host.close();
    assert.equal(
      testTool.codeOf(() =>
        BucketMemory.create('edge').configure({ connectionScope: 'request' }).attach(),
      ),
      'leyyo.bucket.unsupported-scope',
    );

    connections.$testReset();
    buckets.$testReset();
    config.$testReset();
    ScopedMemory.scoped().configure(ScopedMemoryConfig).attach();
    config.load({ sources: [testTool.source({ BUCKET_SCOPED_MEMORY_PREFIX: 'tenants' })] });
    assert.equal(
      await testTool.rejectionCodeOf(new BucketHost().connect()),
      'leyyo.bucket.unsupported-scope',
    );
  });

  test('[bucket-t293] a driver that runs per request takes the request scope, never eager nor creating its bucket; every scope has a text', async () => {
    config.load({ sources: [testTool.source()] });
    const edge = EdgeMemory.edge('edge').configure({ connectionScope: 'request' }).attach();
    assert.equal(edge.connectionScope, 'request');
    const host = new BucketHost();
    await host.connect();
    assert.equal(edge.isConnected, false);
    await edge.ping();
    assert.equal(edge.isConnected, true);
    await host.close();

    // Never eager with the request scope, not even on a driver that is by default: `eager: true`
    // is refused at attach, `BUCKET_EAGER` at start.
    assert.equal(
      testTool.codeOf(() =>
        EdgeMemory.edge('eager').configure({ connectionScope: 'request', eager: true }).attach(),
      ),
      'leyyo.bucket.eager-request',
    );
    connections.$testReset();
    buckets.$testReset();
    config.$testReset();
    EdgeMemory.edge('edge').configure({ connectionScope: 'request' }).attach();
    config.load({ sources: [testTool.source({ BUCKET_EAGER: 'true' }, 'env')] });
    assert.equal(
      await testTool.rejectionCodeOf(new BucketHost().connect()),
      'leyyo.bucket.eager-request',
    );

    // `shouldCreate` opens at start to create the bucket: refused with the request scope, at attach
    // for options in code and at start for a config.
    connections.$testReset();
    buckets.$testReset();
    config.$testReset();
    config.load({ sources: [testTool.source()] });
    assert.equal(
      testTool.codeOf(() =>
        EdgeMemory.edge('create')
          .configure({ connectionScope: 'request', shouldCreate: true })
          .attach(),
      ),
      'leyyo.bucket.create-request',
    );
    connections.$testReset();
    buckets.$testReset();
    config.$testReset();
    CreatingEdgeMemory.creating().configure(ScopedMemoryConfig).attach();
    config.load({ sources: [testTool.source({ BUCKET_SCOPED_MEMORY_PREFIX: 'tenants' })] });
    assert.equal(
      await testTool.rejectionCodeOf(new BucketHost().connect()),
      'leyyo.bucket.create-request',
    );

    const texts = (en as Record<string, Record<string, string> | undefined>)[
      'leyyo.bucket.BucketConnectionScope'
    ];
    testMatch.same(Object.keys(texts ?? {}).sort(), [...BucketConnectionScopeItems].sort());
  });
});
