import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { BUCKET_S3_CONFIG, BucketS3 } from '@leyyo/bucket-s3';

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
  test('[bucket-t306] a plain http:// endpoint off loopback is refused at attach in production; loopback and https go', () => {
    load();
    assert.equal(
      testTool.codeOf(() =>
        BucketS3.create('plain')
          .configure({ name: 'x', endpoint: 'http://minio.velo.example:9000' })
          .attach(),
      ),
      'leyyo.core.transport.refused',
    );
    BucketS3.create('local').configure({ name: 'x', endpoint: 'http://localhost:9000' }).attach();
    BucketS3.create('secure')
      .configure({ name: 'x', endpoint: 'https://minio.velo.example' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[bucket-t308] BUCKET_S3_INSECURE_REASON gives a config its exception when it is read at start', () => {
    load({
      BUCKET_S3_NAME: 'x',
      BUCKET_S3_ENDPOINT: 'http://minio.storage.svc:9000',
      BUCKET_S3_INSECURE_REASON: 'mTLS by the Istio sidecar',
    });
    BucketS3.create().configure(BUCKET_S3_CONFIG).attach().$leyyo.options();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 's3', name: 'main', tls: 'none', reason: 'mTLS by the Istio sidecar' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 1);
  });
});
