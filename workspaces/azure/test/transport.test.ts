import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketAzure } from '@leyyo/bucket-azure';

afterEach(() => {
  buckets.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
});

/** Loads a config of `production` with `env`. */
function load(env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production', ...env })] });
}

describe('transport policy (common-1660)', () => {
  test('[bucket-t310] a plain blob endpoint off loopback is refused in production; Azurite and https go, a SAS never shown', () => {
    load();
    const key = 'AccountKey=a2V5;';
    assert.equal(
      testTool.codeOf(() =>
        BucketAzure.create('plain')
          .configure({
            name: 'x',
            connectionString: `DefaultEndpointsProtocol=http;AccountName=velo;${key}`,
          })
          .attach(),
      ),
      'leyyo.core.transport.refused',
    );
    BucketAzure.create('azurite')
      .configure({ name: 'x', connectionString: 'UseDevelopmentStorage=true' })
      .attach();
    BucketAzure.create('secure')
      .configure({
        name: 'x',
        connectionString: `DefaultEndpointsProtocol=https;AccountName=velo;${key}`,
      })
      .attach();
    BucketAzure.create('sas')
      .configure({
        name: 'x',
        url: 'http://blob.storage.svc/?sv=2025&sig=secret',
        insecure: { reason: 'mTLS by the mesh' },
      })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'azure', name: 'sas', reason: 'mTLS by the mesh' },
    ]);
    assert.ok(!JSON.stringify(transportPolicy.exceptions()).includes('secret'));
  });
});
