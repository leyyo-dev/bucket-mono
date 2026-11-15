import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import { BUCKET_AWS_CONFIG, BucketAws, BucketAwsConfig } from '@leyyo/bucket-aws';

afterEach(() => {
  buckets.$testReset();
});

/** The client config a bucket builds when it opens. */
function clientConfigOf(bucket: BucketAws): Record<string, unknown> {
  return (bucket as unknown as { _configOf(): Record<string, unknown> })._configOf();
}

describe('[2.1] setup', () => {
  test('[2.1.1] no endpoint is needed; the options win over the preset', () => {
    const bucket = BucketAws.create('preset')
      .configure({ name: 'x', region: 'eu-central-1', forcePathStyle: true })
      .attach();
    assert.equal(bucket.tech, 'aws');
    const config = clientConfigOf(bucket);
    assert.equal(config['endpoint'], undefined);
    testMatch.like(config, { region: 'eu-central-1', forcePathStyle: true });
  });
});

// The suite runs when BUCKET_AWS_NAME is set (a bucket the credentials of the environment may
// create objects in), with _REGION and the access key of the SDK's chain; skipped otherwise.
const env = testTool.envOf('BUCKET_AWS');
describe.skipIf(env['name'] === undefined)('[2.2] suite', () => {
  bucketSuite(22, {
    attach: (name, prefix) =>
      BucketAws.create(name)
        .configure({
          name: env['name'] ?? '',
          prefix,
          region: env['region'],
          endpoint: env['endpoint'],
          accessKeyId: env['accessKeyId'],
          secretAccessKey: env['secretAccessKey'],
        })
        .attach(),
    fetchLink: fetch,
  });
});

describe('[3.1] config', () => {
  afterEach(() => {
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[3.1.1] reads BUCKET_AWS_*, the variables of the AWS SDK as aliases', () => {
    vi.stubEnv('AWS_REGION', 'eu-west-1');
    vi.stubEnv('AWS_ENDPOINT_URL', 'http://localstack:4566');
    vi.stubEnv('BUCKET_AWS_NAME', 'files');
    vi.stubEnv('BUCKET_AWS_REGION', undefined);
    vi.stubEnv('BUCKET_AWS_ENDPOINT', undefined);
    vi.stubEnv('AWS_ENDPOINT_URL_S3', undefined);
    const main = BucketAws.create().configure(BUCKET_AWS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      name: 'files',
      region: 'eu-west-1',
      endpoint: 'http://localstack:4566',
    });
  });
});

describe('[3.2] sealed fields', () => {
  test('[3.2.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketAwsConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, [
      'accessKeyId',
      'endpoint',
      'forcePathStyle',
      'name',
      'prefix',
      'region',
      'secretAccessKey',
      'shouldCreate',
    ]);
  });
});
