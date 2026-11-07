import { afterAll, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketRangeError,
  buckets,
  BucketStorageError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import { AzureBucket } from '@leyyo/bucket-azure';

afterAll(() => {
  buckets.$testReset();
});

/** The key of a developer error, or `undefined` for anything else. */
function codeOf(call: () => unknown): string | undefined {
  try {
    call();
  } catch (e) {
    return e instanceof DeveloperError ? e.code : undefined;
  }
  return undefined;
}

/** An error as the library throws it: `RestError` with the service's code and the status. */
function restError(code: string | undefined, status?: number): Error {
  return Object.assign(new Error(code ?? 'rest'), {
    name: 'RestError',
    ...(code === undefined ? {} : { code }),
    ...(status === undefined ? {} : { statusCode: status }),
  });
}

const URL_ONLY = { url: 'https://account.blob.core.windows.net' };

describe('[2.1] setup', () => {
  it('[2.1.1] .azure() is required, with either a connection string or a url', () => {
    expect(codeOf(() => AzureBucket.create('a').bucket({ name: 'x' }).attach())).toBe(
      'leyyo.bucket.missing-options',
    );
    expect(codeOf(() => AzureBucket.create('b').azure({}))).toBe('leyyo.bucket.invalid-options');
    expect(
      codeOf(() => AzureBucket.create('c').azure({ ...URL_ONLY, connectionString: 'x' })),
    ).toBe('leyyo.bucket.invalid-options');
  });

  it('[2.1.2] requestTimeoutMs of .bucket() becomes the try timeout of the pipeline', () => {
    const bucket = AzureBucket.create('timeout')
      .bucket({ name: 'x', requestTimeoutMs: 1500 })
      .azure({ ...URL_ONLY, pipeline: { retryOptions: { maxTries: 2, tryTimeoutInMs: 9000 } } })
      .attach();
    const azure = (bucket as unknown as { _azure: Record<string, unknown> })._azure;
    expect(azure['pipeline']).toEqual({ retryOptions: { maxTries: 2, tryTimeoutInMs: 1500 } });
  });
});

describe('[2.2] errors', () => {
  it('[2.2.1] maps the errors of the library by code, then by status, then by socket code', () => {
    const bucket = AzureBucket.create('errors').bucket({ name: 'x' }).azure(URL_ONLY).attach();
    const cases: [unknown, unknown][] = [
      [restError('BlobNotFound', 404), BucketObjectNotFoundError],
      [restError('ContainerNotFound', 404), BucketNotFoundError],
      [restError('BlobAlreadyExists', 409), BucketConflictError],
      [restError('ConditionNotMet', 412), BucketConflictError],
      [restError('InvalidRange', 416), BucketRangeError],
      [restError('AuthorizationPermissionMismatch', 403), BucketAuthenticationError],
      [restError('ServerBusy', 503), BucketUnavailableError],
      [restError('REQUEST_SEND_ERROR'), BucketUnavailableError],
      [
        Object.assign(new Error('no identity'), { name: 'CredentialUnavailableError' }),
        BucketAuthenticationError,
      ],
      [restError('Unknown', 403), BucketAuthenticationError],
      [restError(undefined, 500), BucketUnavailableError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
      [restError('Weird'), BucketStorageError],
    ];
    for (const [error, cls] of cases) {
      expect(bucket.mapError(error, 'get')).toBeInstanceOf(cls);
    }
  });
});

// A local run (Azurite, its well-known development account):
// AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://localhost:50000/devstoreaccount1;"
const connectionString = process.env['AZURE_STORAGE_CONNECTION_STRING'];
describe.skipIf(connectionString === undefined)('[3] suite', () => {
  bucketSuite(3, {
    attach: (name, prefix) =>
      AzureBucket.create(name)
        .bucket({
          name: process.env['AZURE_CONTAINER'] ?? 'leyyo-test',
          prefix,
          shouldCreate: true,
        })
        .azure({ connectionString: connectionString ?? '' })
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
