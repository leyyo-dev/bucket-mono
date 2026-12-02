import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BucketGcs } from '@leyyo/bucket-gcs';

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
  test('[bucket-t309] an emulator host off loopback is plain HTTP and refused in production; on loopback it goes, with insecure too', () => {
    load();
    assert.equal(
      testTool.codeOf(() =>
        BucketGcs.create('remote')
          .configure({ name: 'x', apiEndpoint: 'gcs.velo.example:4443' })
          .attach(),
      ),
      'leyyo.core.transport.refused',
    );
    BucketGcs.create('local').configure({ name: 'x', apiEndpoint: 'localhost:4443' }).attach();
    BucketGcs.create('excepted')
      .configure({
        name: 'x',
        apiEndpoint: 'gcs.velo.example:4443',
        insecure: { reason: 'a test emulator' },
      })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      {
        kind: 'gcs',
        name: 'excepted',
        address: 'http://gcs.velo.example:4443',
        reason: 'a test emulator',
      },
    ]);
    assert.equal(transportPolicy.exceptions().length, 1);
  });
});
