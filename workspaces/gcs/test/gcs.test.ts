import { Readable } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { config, envSource, registry, Sealed } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketObjectNotFoundError,
  BucketQuotaError,
  BucketRangeError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import type { Storage } from '@google-cloud/storage';
import { BUCKET_GCS_CONFIG, BucketGcs, BucketGcsConfig } from '@leyyo/bucket-gcs';

afterAll(() => {
  buckets.$testReset();
});

/** The options of the client a bucket builds when it opens. */
function clientOptionsOf(bucket: BucketGcs): Record<string, unknown> {
  return (bucket as unknown as { _optionsOf(): Record<string, unknown> })._optionsOf();
}

/** An error as the library throws it: `ApiError` with the HTTP status in `code`. */
function apiError(status: number): Error {
  return Object.assign(new Error(`status ${String(status)}`), { code: status });
}

describe('[2.1] setup', () => {
  it('[2.1.1] requestTimeoutMs of the options wins over the timeout of .native()', () => {
    const bucket = BucketGcs.create('timeout')
      .configure({ name: 'x', projectId: 'p', requestTimeoutMs: 1500 })
      .native({ timeout: 9000, retryOptions: { maxRetries: 1 } })
      .attach();
    expect(clientOptionsOf(bucket)).toMatchObject({
      projectId: 'p',
      timeout: 1500,
      retryOptions: { maxRetries: 1 },
    });
  });

  it('[2.1.2] an endpoint without a scheme is reached over http', () => {
    const bucket = BucketGcs.create('scheme')
      .configure({ name: 'x', apiEndpoint: 'localhost:4443' })
      .attach();
    expect(clientOptionsOf(bucket)).toMatchObject({ apiEndpoint: 'http://localhost:4443' });
  });

  it('[2.1.3] the endpoint of the options wins over STORAGE_EMULATOR_HOST', async () => {
    vi.stubEnv('STORAGE_EMULATOR_HOST', 'http://elsewhere:1');
    try {
      const bucket = BucketGcs.create('endpoint')
        .configure({ name: 'x', apiEndpoint: 'http://localhost:4443/' })
        .attach();
      const storage = await (bucket as unknown as { open(): Promise<Storage> }).open();
      expect(storage.baseUrl).toBe('http://localhost:4443/storage/v1');
      expect(storage.apiEndpoint).toBe('http://localhost:4443');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('[2.2] errors', () => {
  it('[2.2.1] maps the errors of the library by status, then by socket code', () => {
    const bucket = BucketGcs.create('errors').configure({ name: 'x' }).attach();
    const cases: [unknown, unknown][] = [
      [apiError(404), BucketObjectNotFoundError],
      [apiError(412), BucketConflictError],
      [apiError(409), BucketConflictError],
      [apiError(416), BucketRangeError],
      [apiError(401), BucketAuthenticationError],
      [apiError(403), BucketAuthenticationError],
      [apiError(429), BucketQuotaError],
      [
        Object.assign(apiError(403), { errors: [{ reason: 'rateLimitExceeded' }] }),
        BucketQuotaError,
      ],
      [apiError(408), BucketTimeoutError],
      [apiError(503), BucketUnavailableError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
      [apiError(400), BucketStorageError],
      [new Error('weird'), BucketStorageError],
    ];
    for (const [error, cls] of cases) {
      expect(bucket.mapError(error, 'get')).toBeInstanceOf(cls);
    }
  });
});

// The suite runs when BUCKET_GCS_API_ENDPOINT is set, with _PROJECT_ID and _NAME (locally
// fake-gcs-server, my-fake-gcs: http://localhost:4443, bucket leyyo-test); skipped otherwise.
// Links need a service account key, so they run only with GOOGLE_APPLICATION_CREDENTIALS.
const env = testTool.envOf('BUCKET_GCS');
const apiEndpoint = env['apiEndpoint'];
describe.skipIf(apiEndpoint === undefined)('[3] suite', () => {
  bucketSuite(3, {
    attach: (name, prefix) =>
      BucketGcs.create(name)
        .configure({
          name: env['name'] ?? 'leyyo-test',
          prefix,
          shouldCreate: true,
          projectId: env['projectId'] ?? 'leyyo-test',
          apiEndpoint,
        })
        .attach(),
    ...(process.env['GOOGLE_APPLICATION_CREDENTIALS'] === undefined ? {} : { fetchLink: fetch }),
  });
});

describe('[4.1] config', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[4.1.1] the main bucket reads BUCKET_GCS_*, another name its own keys', () => {
    vi.stubEnv('BUCKET_GCS_NAME', 'files');
    vi.stubEnv('BUCKET_GCS_PROJECT_ID', 'acme');
    vi.stubEnv('BUCKET_GCS_API_ENDPOINT', 'http://gcs:4443');
    vi.stubEnv('BUCKET_GCS_AVATARS_NAME', 'avatars');
    vi.stubEnv('BUCKET_GCS_AVATARS_PROJECT_ID', 'other');
    vi.stubEnv('BUCKET_GCS_AVATARS_PREFIX', 'tenants/acme');
    vi.stubEnv('BUCKET_GCS_AVATARS_REQUEST_TIMEOUT_MS', '2000');
    const main = BucketGcs.create().configure(BUCKET_GCS_CONFIG).attach();
    const avatars = BucketGcs.create('avatars').configure(BUCKET_GCS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(main.$leyyo.options()).toMatchObject({
      name: 'files',
      projectId: 'acme',
      apiEndpoint: 'http://gcs:4443',
    });
    expect(avatars.$leyyo.options()).toMatchObject({
      name: 'avatars',
      projectId: 'other',
      requestTimeoutMs: 2000,
    });
    expect(avatars.prefix).toBe('tenants/acme');
  });

  it('[4.1.2] the variables of the Google libraries are aliases', () => {
    vi.stubEnv('BUCKET_GCS_NAME', 'files');
    vi.stubEnv('BUCKET_GCS_PROJECT_ID', undefined);
    vi.stubEnv('BUCKET_GCS_API_ENDPOINT', undefined);
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'from-google');
    vi.stubEnv('STORAGE_EMULATOR_HOST', 'localhost:4443');
    const main = BucketGcs.create().configure(BUCKET_GCS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(main.$leyyo.options()).toMatchObject({
      projectId: 'from-google',
      apiEndpoint: 'localhost:4443',
    });
    expect(clientOptionsOf(main)).toMatchObject({ apiEndpoint: 'http://localhost:4443' });
  });
});

describe('[4.2] sealed fields', () => {
  it('[4.2.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketGcsConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(['apiEndpoint', 'name', 'prefix', 'projectId', 'shouldCreate']);
  });
});

describe('[4.3] reads', () => {
  it('[4.3.1] the bytes are read from the generation of the metadata, so an overwrite in between never mixes them', async () => {
    // Generation 7 was current at getMetadata; generation 8 replaced it before the body was read.
    const asked: unknown[] = [];
    const fake = {
      bucket: () => ({
        file: (_key: string, options?: { generation?: number | string }) => {
          asked.push(options?.generation);
          return {
            getMetadata: () =>
              Promise.resolve([
                { generation: '7', size: '2', etag: 'e7', contentType: 'text/plain' },
              ]),
            createReadStream: () =>
              Readable.from([Buffer.from(options?.generation === '7' ? 'v7' : 'v8-longer')]),
          };
        },
      }),
    } as unknown as Storage;
    const bucket = BucketGcs.create('generation').configure({ name: 'x' }).attach();
    const object = await (
      bucket as unknown as {
        readObject(
          native: Storage,
          key: string,
        ): Promise<{ info: { size: number }; body: Readable }>;
      }
    ).readObject(fake, 'a.txt');
    const chunks: Buffer[] = [];
    for await (const chunk of object.body as AsyncIterable<Buffer>) {
      chunks.push(chunk);
    }
    expect(asked.at(-1)).toBe('7');
    expect(object.info.size).toBe(2);
    expect(Buffer.concat(chunks).toString()).toBe('v7');
  });
});
