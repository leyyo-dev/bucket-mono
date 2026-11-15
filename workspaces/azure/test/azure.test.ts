import { afterAll, afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketQuotaError,
  BucketRangeError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import {
  azure,
  BUCKET_AZURE_CONFIG,
  BucketAzure,
  BucketAzureConfig,
  type BucketAzureNative,
} from '@leyyo/bucket-azure';

afterAll(() => {
  buckets.$testReset();
});

/** The pipeline options a bucket gives its client when it opens. */
function pipelineOf(bucket: BucketAzure): BucketAzureNative {
  return (bucket as unknown as { _pipelineOf(): BucketAzureNative })._pipelineOf();
}

/** The client a bucket creates when it opens, without reaching the storage. */
function clientOf(bucket: BucketAzure): Promise<azure.BlobServiceClient> {
  return (bucket as unknown as { open(): Promise<azure.BlobServiceClient> }).open();
}

/** An error as the library throws it: `RestError` with the service's code and the status. */
function restError(code: string | undefined, status?: number): Error {
  return Object.assign(new Error(code ?? 'rest'), {
    name: 'RestError',
    ...(code === undefined ? {} : { code }),
    ...(status === undefined ? {} : { statusCode: status }),
  });
}

const URL_ONLY = { name: 'x', url: 'https://account.blob.core.windows.net' };

describe('[2.1] setup', () => {
  test('[2.1.1] .configure() is required, and a connection string or a url at open', async () => {
    assert.equal(
      testTool.codeOf(() => BucketAzure.create('a').attach()),
      'leyyo.bucket.missing-options',
    );
    const bucket = BucketAzure.create('b').configure({ name: 'x' }).attach();
    const error = await testTool.rejectionOf(bucket.connect());
    assert.equal(
      error instanceof DeveloperError ? error.code : undefined,
      'leyyo.bucket.azure.missing-account',
    );
  });

  test('[2.1.2] requestTimeoutMs of the options becomes the try timeout of the pipeline', () => {
    const bucket = BucketAzure.create('timeout')
      .configure({ ...URL_ONLY, requestTimeoutMs: 1500 })
      .native({ retryOptions: { maxTries: 2, tryTimeoutInMs: 9000 } })
      .attach();
    testMatch.same(pipelineOf(bucket), { retryOptions: { maxTries: 2, tryTimeoutInMs: 1500 } });
  });

  test('[2.1.3] the connection string wins over the url and keeps the account key', async () => {
    const client = await clientOf(
      BucketAzure.create('both')
        .configure({ ...URL_ONLY, connectionString: 'UseDevelopmentStorage=true' })
        .attach(),
    );
    assert.equal(client.accountName, 'devstoreaccount1');
    assert.ok(client.credential instanceof azure.StorageSharedKeyCredential);
  });

  test('[2.1.4] a url with a SAS is used as it is, any other with DefaultAzureCredential', async () => {
    const sas = await clientOf(
      BucketAzure.create('sas')
        .configure({ name: 'x', url: `${URL_ONLY.url}?sv=2024-01-01&sig=abc` })
        .attach(),
    );
    assert.ok(sas.credential instanceof azure.AnonymousCredential);
    const plain = await clientOf(BucketAzure.create('plain').configure(URL_ONLY).attach());
    assert.ok(!(plain.credential instanceof azure.AnonymousCredential));
    const key = new azure.StorageSharedKeyCredential(
      'account',
      Buffer.from('key').toString('base64'),
    );
    const given = await clientOf(
      BucketAzure.create('given')
        .configure({ ...URL_ONLY, credential: key })
        .attach(),
    );
    assert.equal(given.credential, key);
  });
});

describe('[2.2] errors', () => {
  test('[2.2.1] maps the errors of the library by code, then by status, then by socket code', () => {
    const bucket = BucketAzure.create('errors').configure(URL_ONLY).attach();
    const cases: [unknown, abstract new (...args: never[]) => object][] = [
      [restError('BlobNotFound', 404), BucketObjectNotFoundError],
      [restError('ContainerNotFound', 404), BucketNotFoundError],
      [restError('BlobAlreadyExists', 409), BucketConflictError],
      [restError('ConditionNotMet', 412), BucketConflictError],
      [restError('InvalidRange', 416), BucketRangeError],
      [restError('AuthorizationPermissionMismatch', 403), BucketAuthenticationError],
      [restError('ServerBusy', 503), BucketQuotaError],
      [restError(undefined, 429), BucketQuotaError],
      [restError(undefined, 504), BucketTimeoutError],
      [restError('REQUEST_SEND_ERROR'), BucketUnavailableError],
      [
        Object.assign(new Error('no identity'), { name: 'CredentialUnavailableError' }),
        BucketAuthenticationError,
      ],
      [restError('Unknown', 403), BucketAuthenticationError],
      [restError(undefined, 500), BucketStorageError],
      [restError('InternalError', 500), BucketStorageError],
      [restError(undefined, 503), BucketQuotaError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
      [restError('Weird'), BucketStorageError],
    ];
    for (const [error, cls] of cases) {
      assert.ok(bucket.mapError(error, 'get') instanceof cls);
    }
  });
});

// The suite runs when BUCKET_AZURE_CONNECTION_STRING is set, with _NAME (locally Azurite,
// my-azurite: UseDevelopmentStorage=true, container leyyo-test); skipped otherwise.
const env = testTool.envOf('BUCKET_AZURE');
const connectionString = env['connectionString'];
describe.skipIf(connectionString === undefined)('[3] suite', () => {
  bucketSuite(3, {
    attach: (name, prefix) =>
      BucketAzure.create(name)
        .configure({
          name: env['name'] ?? 'leyyo-test',
          prefix,
          shouldCreate: true,
          connectionString,
        })
        .attach(),
    // An upload through a SAS link names the blob type.
    fetchLink: (url, init) =>
      fetch(url, {
        ...init,
        headers: {
          ...init.headers,
          ...(init.method === 'PUT' ? { 'x-ms-blob-type': 'BlockBlob' } : {}),
        },
      }),
  });
});

describe('[4.1] config', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[4.1.1] the main bucket reads BUCKET_AZURE_*, another name its own keys', () => {
    vi.stubEnv('BUCKET_AZURE_NAME', 'files');
    vi.stubEnv('BUCKET_AZURE_CONNECTION_STRING', 'UseDevelopmentStorage=true');
    vi.stubEnv('BUCKET_AZURE_SHOULD_CREATE', 'true');
    vi.stubEnv('BUCKET_AZURE_INVOICES_NAME', 'invoices');
    vi.stubEnv('BUCKET_AZURE_INVOICES_URL', 'https://acme.blob.core.windows.net');
    vi.stubEnv('BUCKET_AZURE_INVOICES_PREFIX', 'tenants/acme');
    vi.stubEnv('BUCKET_AZURE_INVOICES_LINK_TTL_SECONDS', '600');
    const main = BucketAzure.create().configure(BUCKET_AZURE_CONFIG).attach();
    const invoices = BucketAzure.create('invoices').configure(BUCKET_AZURE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      name: 'files',
      connectionString: 'UseDevelopmentStorage=true',
      shouldCreate: true,
    });
    testMatch.like(invoices.$leyyo.options(), {
      name: 'invoices',
      url: 'https://acme.blob.core.windows.net',
      linkTtlSeconds: 600,
    });
    assert.equal(invoices.prefix, 'tenants/acme');
  });

  test('[4.1.2] a config without a connection string or a url fails at open', async () => {
    vi.stubEnv('BUCKET_AZURE_EMPTY_NAME', 'files');
    const bucket = BucketAzure.create('empty').configure(BUCKET_AZURE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    const error = await testTool.rejectionOf(bucket.connect());
    assert.equal(
      error instanceof DeveloperError ? error.code : undefined,
      'leyyo.bucket.azure.missing-account',
    );
  });
});

describe('[4.2] sealed fields', () => {
  test('[4.2.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketAzureConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['connectionString', 'name', 'prefix', 'shouldCreate', 'url']);
  });
});
