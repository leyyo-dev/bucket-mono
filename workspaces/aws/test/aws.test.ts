import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket-testing';
import { BUCKET_AWS_CONFIG, BucketAws, BucketAwsConfig } from '@leyyo/bucket-aws';
import { vitestKit } from '@leyyo/test/vitest';

afterEach(() => {
  buckets.$testReset();
});

/** The client config a bucket builds when it opens. */
function clientConfigOf(bucket: BucketAws): Record<string, unknown> {
  return (bucket as unknown as { _configOf(): Record<string, unknown> })._configOf();
}

describe('setup', () => {
  test('[bucket-t24] no endpoint is needed; the options win over the preset', () => {
    const bucket = BucketAws.create('preset')
      .configure({ name: 'x', region: 'eu-central-1', forcePathStyle: true })
      .attach();
    assert.equal(bucket.tech, 'aws');
    const config = clientConfigOf(bucket);
    assert.equal(config['endpoint'], undefined);
    testMatch.like(config, { region: 'eu-central-1', forcePathStyle: true });
  });

  test('[bucket-t25] a role is assumed through a provider of @leyyo/cloud-aws', () => {
    const bucket = BucketAws.create('role')
      .configure({ name: 'x', region: 'eu-central-1', roleArn: 'arn:aws:iam::1:role/files' })
      .attach();
    assert.equal(typeof clientConfigOf(bucket)['credentials'], 'function');
  });

  test('[bucket-t26] credential options that do not fit together fail at connect', async () => {
    const bucket = BucketAws.create('misfit')
      .configure({
        name: 'x',
        region: 'eu-central-1',
        profile: 'dev',
        accessKeyId: 'id',
        secretAccessKey: 's',
      })
      .attach();
    const error = await testTool.rejectionOf(bucket.connect());
    assert.equal(
      error instanceof DeveloperError ? error.code : undefined,
      'leyyo.cloud.aws.conflicting-credentials',
    );
  });
});

// The suite runs when BUCKET_AWS_NAME is set (a bucket the credentials of the environment may
// create objects in), with _REGION and the access key of the SDK's chain; skipped otherwise.
const env = testTool.envOf('BUCKET_AWS');
describe.skipIf(env['name'] === undefined)('suite', () => {
  vitestKit.useRealRun({ package: '@leyyo/bucket-aws', target: 'Amazon S3', kind: 'account' });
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

describe('config', () => {
  afterEach(() => {
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[bucket-t27] reads BUCKET_AWS_*, the variables of the AWS SDK as aliases', () => {
    vi.stubEnv('AWS_REGION', 'eu-west-1');
    vi.stubEnv('AWS_ENDPOINT_URL', 'https://localstack:4566');
    vi.stubEnv('BUCKET_AWS_NAME', 'files');
    vi.stubEnv('BUCKET_AWS_REGION', undefined);
    vi.stubEnv('BUCKET_AWS_ENDPOINT', undefined);
    vi.stubEnv('AWS_ENDPOINT_URL_S3', undefined);
    const main = BucketAws.create().configure(BUCKET_AWS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      name: 'files',
      region: 'eu-west-1',
      endpoint: 'https://localstack:4566',
    });
  });

  test('[bucket-t28] reads the credential fields of @leyyo/cloud-aws under BUCKET_AWS_*', () => {
    vi.stubEnv('BUCKET_AWS_NAME', 'files');
    vi.stubEnv('BUCKET_AWS_PROFILE', 'dev');
    vi.stubEnv('BUCKET_AWS_ROLE_ARN', 'arn:aws:iam::1:role/files');
    vi.stubEnv('BUCKET_AWS_ROLE_SESSION_NAME', 'files');
    vi.stubEnv('BUCKET_AWS_EXTERNAL_ID', 'ext');
    vi.stubEnv('BUCKET_AWS_SESSION_TOKEN', undefined);
    const main = BucketAws.create().configure(BUCKET_AWS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      profile: 'dev',
      roleArn: 'arn:aws:iam::1:role/files',
      roleSessionName: 'files',
      externalId: 'ext',
    });
  });
});

describe('sealed fields', () => {
  test('[bucket-t29] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketAwsConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, [
      'accessKeyId',
      'endpoint',
      'externalId',
      'forcePathStyle',
      'name',
      'prefix',
      'profile',
      'region',
      'roleArn',
      'roleSessionName',
      'secretAccessKey',
      'sessionToken',
      'shouldCreate',
      'webIdentityTokenFile',
    ]);
  });
});
