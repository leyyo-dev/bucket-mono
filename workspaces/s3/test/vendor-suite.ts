import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  DeveloperError,
  envSource,
  registry,
  Sealed,
  transportPolicy,
  type AnyClass,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { buckets } from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket-testing';
import type { BucketS3, BucketS3Options } from '@leyyo/bucket-s3';
import { vitestKit } from '@leyyo/test/vitest';

/** A vendor driver on the S3 driver, as its tests use it. */
interface S3VendorDriver {
  create(name?: string): { configure(source: BucketS3Options | string): { attach(): BucketS3 } };
}

/** What the tests of a vendor driver on the S3 driver differ in. */
export interface S3VendorTarget {
  /** The vendor as its test names it: `Backblaze B2`. */
  readonly label: string;
  /** The tech of the driver: `b2`. */
  readonly tech: string;
  /** The driver's class. */
  readonly driver: S3VendorDriver;
  /** The FQN token of the driver's config. */
  readonly configToken: string;
  /** The driver's config class. */
  readonly configClass: AnyClass;
  /** The prefix of the driver's keys: `BUCKET_B2`. */
  readonly prefix: string;
  /** What the shared suite runs against when the keys are set (`vitestKit.useRealRun`). */
  readonly realRun: Parameters<typeof vitestKit.useRealRun>[0];
  /** What the vendor's preset adds to the client config. */
  readonly preset: Readonly<Record<string, unknown>>;
  /** Tests of the shared suite the vendor cannot pass, with the reason (`bucketSuite`'s gaps). */
  readonly gaps?: Readonly<Record<string, string>>;
}

/** The client config a bucket builds when it opens. */
function clientConfigOf(bucket: BucketS3): Record<string, unknown> {
  return (bucket as unknown as { _configOf(): Record<string, unknown> })._configOf();
}

/**
 * The tests every vendor driver on the S3 driver shares: the preset, the shared suite when
 * `{prefix}_ENDPOINT` is set (with `_NAME`, `_REGION`, `_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY`,
 * the "Env" block of the container in the leyyo catalog), the config and the sealed fields.
 */
export function s3VendorSuite(target: S3VendorTarget): void {
  const { driver, prefix } = target;

  afterEach(() => {
    buckets.$testReset();
  });

  describe('setup', () => {
    test(`[bucket-t307] ${target.label}: a plain http:// endpoint off loopback is refused at attach in production, accepted with insecure`, () => {
      config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production' })] });
      try {
        const endpoint = 'http://objects.velo.example:9000';
        assert.equal(
          testTool.codeOf(() => driver.create('plain').configure({ name: 'x', endpoint }).attach()),
          'leyyo.core.transport.refused',
        );
        driver
          .create('excepted')
          .configure({ name: 'x', endpoint, insecure: { reason: 'a closed storage network' } })
          .attach();
        driver.create('local').configure({ name: 'x', endpoint: 'http://127.0.0.1:9000' }).attach();
        testMatch.like(transportPolicy.exceptions(), [
          { kind: target.tech, name: 'excepted', reason: 'a closed storage network' },
        ]);
        assert.equal(transportPolicy.exceptions().length, 1);
      } finally {
        config.$testReset();
        transportPolicy.$testReset();
      }
    });

    test(`[bucket-t197] the preset of ${target.label}, the options over it; an endpoint is needed`, async () => {
      const bucket = driver
        .create('preset')
        .configure({ name: 'x', endpoint: 'https://s3:9000', region: 'eu-1' })
        .attach();
      assert.equal(bucket.tech, target.tech);
      testMatch.like(clientConfigOf(bucket), { ...target.preset, region: 'eu-1' });
      const none = driver.create('none').configure({ name: 'x' }).attach();
      const error = await testTool.rejectionOf(none.connect());
      assert.equal(
        error instanceof DeveloperError ? error.code : undefined,
        'leyyo.bucket.invalid-options',
      );
    });
  });

  const env = testTool.envOf(prefix);
  describe.skipIf(env['endpoint'] === undefined)('suite', () => {
    vitestKit.useRealRun(target.realRun);
    bucketSuite(22, {
      attach: (name, objectPrefix) =>
        driver
          .create(name)
          .configure({
            name: env['name'] ?? 'leyyo-test',
            prefix: objectPrefix,
            shouldCreate: true,
            endpoint: env['endpoint'],
            region: env['region'],
            accessKeyId: env['accessKeyId'],
            secretAccessKey: env['secretAccessKey'],
          })
          .attach(),
      fetchLink: fetch,
      ...(target.gaps === undefined ? {} : { gaps: target.gaps }),
    });
  });

  describe('config', () => {
    afterEach(() => {
      config.$testReset();
      vi.unstubAllEnvs();
    });

    test(`[bucket-t198] the main bucket reads ${prefix}_*, another name its own keys`, () => {
      vi.stubEnv(`${prefix}_NAME`, 'files');
      vi.stubEnv(`${prefix}_ENDPOINT`, 'https://s3:9000');
      vi.stubEnv(`${prefix}_ACCESS_KEY_ID`, 'id');
      vi.stubEnv(`${prefix}_AVATARS_NAME`, 'avatars');
      vi.stubEnv(`${prefix}_AVATARS_ENDPOINT`, 'https://other:9000');
      const main = driver.create().configure(target.configToken).attach();
      const avatars = driver.create('avatars').configure(target.configToken).attach();
      config.load({ sources: [envSource()] });
      testMatch.like(main.$leyyo.options(), {
        name: 'files',
        endpoint: 'https://s3:9000',
        accessKeyId: 'id',
      });
      testMatch.like(avatars.$leyyo.options(), {
        name: 'avatars',
        endpoint: 'https://other:9000',
      });
    });
  });

  describe('sealed fields', () => {
    test('[bucket-t199] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
      const sealed = registry
        .decoratorsOf(target.configClass, { def: registry.get(Sealed) })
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
}
