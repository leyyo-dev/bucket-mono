import { afterAll, afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketInputError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketQuotaError,
  BucketRangeError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket-testing';
import { azureCredentials } from '@leyyo/cloud-azure';
import {
  BUCKET_AZURE_CONFIG,
  BucketAzure,
  BucketAzureConfig,
  type BucketAzureNative,
} from '@leyyo/bucket-azure';
import { azure } from '@leyyo/bucket-azure/sdk';
import { vitestKit } from '@leyyo/test/vitest';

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

describe('setup', () => {
  test('[bucket-t30] .configure() is required, and a connection string or a url at open', async () => {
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

  test('[bucket-t31] requestTimeoutMs of the options becomes the try timeout of the pipeline', () => {
    const bucket = BucketAzure.create('timeout')
      .configure({ ...URL_ONLY, requestTimeoutMs: 1500 })
      .native({ retryOptions: { maxTries: 2, tryTimeoutInMs: 9000 } })
      .attach();
    testMatch.same(pipelineOf(bucket), { retryOptions: { maxTries: 2, tryTimeoutInMs: 1500 } });
  });

  test('[bucket-t32] the connection string wins over the url and keeps the account key', async () => {
    const client = await clientOf(
      BucketAzure.create('both')
        .configure({ ...URL_ONLY, connectionString: 'UseDevelopmentStorage=true' })
        .attach(),
    );
    assert.equal(client.accountName, 'devstoreaccount1');
    assert.ok(client.credential instanceof azure.StorageSharedKeyCredential);
  });

  test('[bucket-t33] a url with a SAS is used as it is, any other with the Entra ID credential', async () => {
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

  test('[bucket-t34] a url without a SAS takes the credential of @leyyo/cloud-azure for the Entra ID options', async () => {
    const token = {
      getToken: () => Promise.resolve({ token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }),
    };
    const asked: unknown[] = [];
    const credentialOf = vi.spyOn(azureCredentials, 'credentialOf').mockImplementation((o) => {
      asked.push(o.managedIdentityClientId);
      return token;
    });
    try {
      const client = await clientOf(
        BucketAzure.create('entra')
          .configure({ ...URL_ONLY, managedIdentityClientId: 'files-identity' })
          .attach(),
      );
      assert.deepEqual(asked, ['files-identity']);
      assert.ok(!(client.credential instanceof azure.AnonymousCredential));
    } finally {
      credentialOf.mockRestore();
    }
  });

  test('[bucket-t35] one way to authenticate: a credential, a connection string, a SAS or Entra ID', async () => {
    const key = new azure.StorageSharedKeyCredential(
      'account',
      Buffer.from('key').toString('base64'),
    );
    for (const options of [
      { ...URL_ONLY, credential: key, clientId: 'c', tenantId: 't', clientSecret: 's' },
      { name: 'x', connectionString: 'UseDevelopmentStorage=true', managedIdentityClientId: 'mi' },
      { name: 'x', url: `${URL_ONLY.url}?sv=2024-01-01&sig=abc`, managedIdentityClientId: 'mi' },
      { name: 'x', connectionString: 'UseDevelopmentStorage=true', credential: key },
    ]) {
      const error = await testTool.rejectionOf(() =>
        clientOf(BucketAzure.create('repeated').configure(options).attach()),
      );
      assert.equal(
        error instanceof DeveloperError ? error.code : undefined,
        'leyyo.bucket.azure.repeated-credential',
      );
      buckets.$testReset();
    }
  });
});

describe('links', () => {
  test('[bucket-t276] a SAS cannot bind the size of an upload, so a put link with one is a developer error', async () => {
    const bucket = BucketAzure.create('sized').configure(URL_ONLY).attach();
    assert.equal(bucket.canBindSize, false);
    testMatch.like(
      await testTool.rejectionOf(bucket.signUrl('a.bin', { method: 'put', contentLengthBytes: 5 })),
      { code: 'leyyo.bucket.no-size-binding', params: { connection: 'sized', driver: 'azure' } },
    );
  });
});

describe('errors', () => {
  test('[bucket-t36] maps the errors of the library by code, then by status, then by socket code', () => {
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
// ly-azurite: the full connection string of its "Env" block in the leyyo catalog, container
// leyyo-test); skipped otherwise.
const env = testTool.envOf('BUCKET_AZURE');
const connectionString = env['connectionString'];
describe.skipIf(connectionString === undefined)('suite', () => {
  // The connection string of Azurite names its fixed account; any other is an Azure account.
  vitestKit.useRealRun(
    connectionString?.includes('devstoreaccount1') === true
      ? {
          package: '@leyyo/bucket-azure',
          target: 'Azurite (mcr.microsoft.com/azure-storage/azurite, Blob)',
          kind: 'emulator',
        }
      : { package: '@leyyo/bucket-azure', target: 'Azure Blob Storage', kind: 'account' },
  );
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

describe.skipIf(connectionString === undefined)('multipart uploads', () => {
  test('[bucket-t378] an upload id carries nothing a client could change, and its blobs are never listed and go with an abort', async () => {
    const bucket = BucketAzure.create('parts')
      .configure({
        name: env['name'] ?? 'leyyo-test',
        prefix: `parts-${String(process.pid)}`,
        shouldCreate: true,
        connectionString,
      })
      .attach();
    await bucket.connect();
    const bytes = new TextEncoder().encode('x');
    const upload = await bucket.startMultipart('a.png', {
      contentType: 'image/png',
      metadata: { scan: 'pending' },
    });
    const part = await bucket.putPart(upload, 1, bytes);
    assert.match(upload.uploadId, /^[0-9a-f-]{36}$/);
    // The form of the ids until 2026-12-25: a nonce and the headers, which the client could write.
    const forged = `${'a'.repeat(16)}.${Buffer.from('{"contentType":"text/html"}').toString('base64url')}`;
    for (const uploadId of [forged, '../other']) {
      await assert.rejects(
        bucket.completeMultipart({ ...upload, uploadId }, [part]),
        BucketInputError,
      );
    }
    // An upload writes its own key only.
    await assert.rejects(
      bucket.completeMultipart({ ...upload, key: 'b.png' }, [part]),
      BucketObjectNotFoundError,
    );
    const listed = await bucket.list({ limit: 100, delimiter: '/' });
    testMatch.same([listed.items, listed.prefixes], [[], []]);
    await bucket.abortMultipart(upload);
    const container = (await clientOf(bucket)).getContainerClient(env['name'] ?? 'leyyo-test');
    const left: string[] = [];
    for await (const blob of container.listBlobsFlat({
      prefix: `parts-${String(process.pid)}/`,
      includeUncommitedBlobs: true,
    })) {
      left.push(blob.name);
    }
    testMatch.same(left, []);
    await bucket.close();
  });
});

describe('config', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[bucket-t37] the main bucket reads BUCKET_AZURE_*, another name its own keys', () => {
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

  test('[bucket-t38] a config without a connection string or a url fails at open', async () => {
    vi.stubEnv('BUCKET_AZURE_EMPTY_NAME', 'files');
    const bucket = BucketAzure.create('empty').configure(BUCKET_AZURE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    const error = await testTool.rejectionOf(bucket.connect());
    assert.equal(
      error instanceof DeveloperError ? error.code : undefined,
      'leyyo.bucket.azure.missing-account',
    );
  });

  test('[bucket-t39] the Entra ID fields of @leyyo/cloud-azure are read under BUCKET_AZURE_*', () => {
    vi.stubEnv('BUCKET_AZURE_NAME', 'files');
    vi.stubEnv('BUCKET_AZURE_URL', 'https://acme.blob.core.windows.net');
    vi.stubEnv('BUCKET_AZURE_TENANT_ID', 'tenant');
    vi.stubEnv('BUCKET_AZURE_CLIENT_ID', 'app');
    vi.stubEnv('BUCKET_AZURE_CLIENT_CERTIFICATE_PATH', '/certs/app.pem');
    const bucket = BucketAzure.create().configure(BUCKET_AZURE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(bucket.$leyyo.options(), {
      tenantId: 'tenant',
      clientId: 'app',
      clientCertificatePath: '/certs/app.pem',
    });
  });
});

describe('sealed fields', () => {
  test('[bucket-t40] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketAzureConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, [
      'authorityHost',
      'clientCertificatePassword',
      'clientCertificatePath',
      'clientId',
      'clientSecret',
      'connectionString',
      'federatedTokenFile',
      'managedIdentityClientId',
      'name',
      'prefix',
      'shouldCreate',
      'tenantId',
      'url',
    ]);
  });
});

describe('time limits (dsr.10.3)', () => {
  /** The key of Azurite's well-known development account. */
  const DEV_KEY =
    'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==';

  /**
   * A storage on a local port: it answers the check of the container, starts the answer of a
   * download and then stops sending, and never answers anything else.
   */
  async function stallingServer(): Promise<{ connectionString: string; close(): Promise<void> }> {
    const server = createServer((request, response) => {
      const url = request.url ?? '';
      if (url.includes('restype=container')) {
        response.writeHead(200, { 'x-ms-version': '2025-01-05' });
        response.end();
      } else if (request.method === 'GET' && url.includes('/x/a.txt')) {
        response.writeHead(200, {
          'content-length': '10',
          'content-type': 'text/plain',
          etag: '"e"',
          'last-modified': new Date(0).toUTCString(),
        });
        response.write('ab');
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    return {
      connectionString: `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${DEV_KEY};BlobEndpoint=http://127.0.0.1:${String(port)}/devstoreaccount1;`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  /** The policies a client was given on top of the defaults. */
  function factoriesOf(client: azure.BlobServiceClient): readonly unknown[] {
    return (client as unknown as { pipeline: { factories: readonly unknown[] } }).pipeline
      .factories;
  }

  test('[bucket-t41] every request gets a limit, 5 minutes without requestTimeoutMs; 0 turns it off', async () => {
    const plain = await clientOf(BucketAzure.create('limit-default').configure(URL_ONLY).attach());
    const [limit] = factoriesOf(plain) as azure.RequestPolicyFactory[];
    let seen: number | undefined;
    const next = {
      sendRequest: (request: azure.WebResource): Promise<azure.HttpOperationResponse> => {
        seen = request.timeout;
        return Promise.resolve({} as azure.HttpOperationResponse);
      },
    };
    await limit?.create(next, {} as azure.RequestPolicyOptions).sendRequest({
      timeout: 0,
    } as azure.WebResource);
    assert.equal(seen, 300_000);
    const off = await clientOf(
      BucketAzure.create('limit-off')
        .configure({ ...URL_ONLY, requestTimeoutMs: 0 })
        .attach(),
    );
    assert.equal(factoriesOf(off).length, 0);
  });

  test('[bucket-t42] a storage that never answers fails the call with BucketTimeoutError', async () => {
    const server = await stallingServer();
    try {
      const bucket = BucketAzure.create('limit-silent')
        .configure({ name: 'x', connectionString: server.connectionString, requestTimeoutMs: 200 })
        .native({ retryOptions: { maxTries: 1 } })
        .attach();
      await bucket.connect();
      const error = await testTool.rejectionOf(bucket.stat('b.txt'));
      assert.ok(error instanceof BucketTimeoutError);
      await bucket.close();
    } finally {
      await server.close();
    }
  });

  test('[bucket-t43] a download whose body stalls fails with BucketTimeoutError', async () => {
    const server = await stallingServer();
    try {
      const bucket = BucketAzure.create('limit-body')
        .configure({ name: 'x', connectionString: server.connectionString, requestTimeoutMs: 200 })
        .native({ retryOptions: { maxTries: 1 } })
        .attach();
      await bucket.connect();
      const { body } = await bucket.get('a.txt');
      const error = await testTool.rejectionOf(
        (async () => {
          for await (const chunk of body) {
            assert.ok(chunk.byteLength >= 0);
          }
        })(),
      );
      assert.ok(error instanceof BucketTimeoutError);
      await bucket.close();
    } finally {
      await server.close();
    }
  });
  test('[bucket-t44] a copy the storage keeps pending fails with BucketTimeoutError and is stopped on the storage', async () => {
    const seen: string[] = [];
    const server = createServer((request, response) => {
      const url = request.url ?? '';
      const copyHeaders = {
        'x-ms-version': '2025-01-05',
        'x-ms-copy-id': 'c1',
        'x-ms-copy-status': 'pending',
        etag: '"e"',
        'last-modified': new Date(0).toUTCString(),
      };
      if (url.includes('restype=container')) {
        response.writeHead(200, { 'x-ms-version': '2025-01-05' });
        response.end();
      } else if (request.method === 'PUT' && url.includes('comp=copy')) {
        seen.push(String(request.headers['x-ms-copy-action']));
        response.writeHead(204, { 'x-ms-version': '2025-01-05' });
        response.end();
      } else if (request.method === 'PUT') {
        response.writeHead(202, copyHeaders);
        response.end();
      } else {
        // The properties of the target: the copy is still pending.
        response.writeHead(200, { ...copyHeaders, 'content-length': '0' });
        response.end();
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    try {
      const bucket = BucketAzure.create('limit-copy')
        .configure({
          name: 'x',
          connectionString: `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${DEV_KEY};BlobEndpoint=http://127.0.0.1:${String(port)}/devstoreaccount1;`,
          requestTimeoutMs: 200,
        })
        .native({ retryOptions: { maxTries: 1 } })
        .attach();
      await bucket.connect();
      const startedAt = Date.now();
      const error = await testTool.rejectionOf(bucket.copy('a.txt', 'b.txt'));
      assert.ok(error instanceof BucketTimeoutError);
      assert.ok(Date.now() - startedAt < 5000);
      for (let index = 0; index < 50 && !seen.includes('abort'); index++) {
        await testTool.settle(20);
      }
      testMatch.same(seen, ['abort']);
      await bucket.close();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});

test('[bucket-t391] a create-only put whose answer was lost is no conflict with itself; the blob of another writer is one', async () => {
  for (const stored of ['own', 'other']) {
    const state = { puts: 0, token: '' };
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        if (request.url?.includes('restype=container') === true) {
          response.writeHead(200).end();
          return;
        }
        if (request.method === 'PUT') {
          state.puts += 1;
          if (state.puts === 1) {
            state.token =
              stored === 'own' ? String(request.headers['x-ms-meta-_leyyo_write']) : 'theirs';
            // The blob is stored; the answer never arrives.
            request.socket.destroy();
            return;
          }
          response.writeHead(409, { 'x-ms-error-code': 'BlobAlreadyExists' }).end();
          return;
        }
        response
          .writeHead(200, {
            etag: '"e1"',
            'last-modified': new Date(0).toUTCString(),
            'x-ms-meta-owner': 'me',
            'x-ms-meta-_leyyo_write': state.token,
          })
          .end();
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    const key = Buffer.from('key').toString('base64');
    const bucket = BucketAzure.create(`lossy-${stored}`)
      .configure({
        name: 'x',
        connectionString: `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${key};BlobEndpoint=http://127.0.0.1:${String(port)}/devstoreaccount1;`,
      })
      .native({ retryOptions: { retryDelayInMs: 10, maxRetryDelayInMs: 20 } })
      .attach();
    await bucket.connect();
    const put = bucket.put('lock', 'locked', { canOverwrite: false, metadata: { owner: 'me' } });
    if (stored === 'own') {
      assert.equal((await put).etag, 'e1');
      testMatch.same((await bucket.stat('lock')).metadata, { owner: 'me' });
    } else {
      await assert.rejects(put, BucketConflictError);
    }
    assert.equal(state.puts, 2);
    await bucket.close();
  }
});
