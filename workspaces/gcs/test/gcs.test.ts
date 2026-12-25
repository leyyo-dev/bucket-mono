import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { afterAll, afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketInputError,
  BucketObjectNotFoundError,
  BucketQuotaError,
  BucketRangeError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
  type BucketLinkRequest,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket-testing';
import type { Storage } from '@google-cloud/storage';
import {
  BUCKET_GCS_CONFIG,
  BucketGcs,
  BucketGcsConfig,
  type BucketGcsNative,
} from '@leyyo/bucket-gcs';
import { gcs } from '@leyyo/bucket-gcs/sdk';
import { gcpCredentials } from '@leyyo/cloud-gcp';
import { vitestKit } from '@leyyo/test/vitest';

afterAll(() => {
  buckets.$testReset();
});

/** The protected signing of the driver, called with a client of the test's own. */
interface LinkSigner {
  signLink(native: Storage, key: string, request: BucketLinkRequest): Promise<string>;
}

/** The options of the client a bucket builds when it opens. */
function clientOptionsOf(bucket: BucketGcs): Record<string, unknown> {
  return (bucket as unknown as { _optionsOf(): Record<string, unknown> })._optionsOf();
}

/** An error as the library throws it: `ApiError` with the HTTP status in `code`. */
function apiError(status: number): Error {
  return Object.assign(new Error(`status ${String(status)}`), { code: status });
}

describe('setup', () => {
  test('[bucket-t146] requestTimeoutMs of the options wins over the timeout of .native()', () => {
    const bucket = BucketGcs.create('timeout')
      .configure({ name: 'x', projectId: 'p', requestTimeoutMs: 1500 })
      .native({ timeout: 9000, retryOptions: { maxRetries: 1 } })
      .attach();
    testMatch.like(clientOptionsOf(bucket), {
      projectId: 'p',
      timeout: 1500,
      retryOptions: { maxRetries: 1 },
    });
  });

  test('[bucket-t147] an endpoint without a scheme is reached over http', () => {
    const bucket = BucketGcs.create('scheme')
      .configure({ name: 'x', apiEndpoint: 'localhost:4443' })
      .attach();
    testMatch.like(clientOptionsOf(bucket), { apiEndpoint: 'http://localhost:4443' });
  });

  test('[bucket-t148] the endpoint of the options wins over STORAGE_EMULATOR_HOST', async () => {
    vi.stubEnv('STORAGE_EMULATOR_HOST', 'http://elsewhere:1');
    try {
      const bucket = BucketGcs.create('endpoint')
        .configure({ name: 'x', apiEndpoint: 'http://localhost:4443/' })
        .attach();
      const storage = await (bucket as unknown as { open(): Promise<Storage> }).open();
      assert.equal(storage.baseUrl, 'http://localhost:4443/storage/v1');
      assert.equal(storage.apiEndpoint, 'http://localhost:4443');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('[bucket-t149] the credentials of @leyyo/cloud-gcp log in only with a source and no login of .native()', async () => {
    const auth = { marker: 'cloud-gcp' };
    const authOf = vi
      .spyOn(gcpCredentials, 'authOf')
      .mockResolvedValue(auth as unknown as Awaited<ReturnType<typeof gcpCredentials.authOf>>);
    try {
      const opened = async (bucket: BucketGcs): Promise<Storage> =>
        (bucket as unknown as { open(): Promise<Storage> }).open();
      const withSource = BucketGcs.create('source')
        .configure({ name: 'x', impersonateServiceAccount: 'sa@p.iam.gserviceaccount.com' })
        .attach();
      const storage = await opened(withSource);
      assert.equal(authOf.mock.calls.length, 1);
      assert.equal(
        authOf.mock.calls[0]?.[0].impersonateServiceAccount,
        'sa@p.iam.gserviceaccount.com',
      );
      // The library wraps a login that is not its own GoogleAuth into one that holds it.
      assert.equal(
        (storage.authClient as unknown as { cachedCredential?: unknown }).cachedCredential,
        auth,
      );
      await opened(BucketGcs.create('adc').configure({ name: 'x', projectId: 'p' }).attach());
      await opened(
        BucketGcs.create('native')
          .configure({ name: 'x', credentialsJson: '{}' })
          .native({ authClient: auth as unknown as NonNullable<BucketGcsNative['authClient']> })
          .attach(),
      );
      assert.equal(authOf.mock.calls.length, 1);
    } finally {
      authOf.mockRestore();
    }
  });

  test('[bucket-t150] a credentials JSON that is not an object fails at connect', async () => {
    const bucket = BucketGcs.create('bad-json')
      .configure({ name: 'x', credentialsJson: 'not json' })
      .attach();
    const error = await testTool.rejectionOf(bucket.connect());
    assert.equal((error as { code?: string }).code, 'leyyo.cloud.gcp.invalid-credentials');
  });
});

describe('links', () => {
  test('[bucket-t275] a put link signs x-goog-content-length-range when it binds a size, and only then', async () => {
    const bucket = BucketGcs.create('sized').configure({ name: 'x', projectId: 'p' }).attach();
    // V4 signing needs a service account key; a generated one signs without a server.
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const storage = new gcs.Storage({
      projectId: 'p',
      credentials: {
        client_email: 'signer@p.iam.gserviceaccount.com',
        private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      },
    });
    const sign = (request: BucketLinkRequest): Promise<string> =>
      (bucket as unknown as LinkSigner).signLink(storage, 'a.bin', request);
    const base = { method: 'put', expiresInSeconds: 60, contentType: 'text/plain' } as const;
    const signedOf = (url: string): string[] =>
      (new URL(url).searchParams.get('X-Goog-SignedHeaders') ?? '').split(';');
    assert.ok(
      signedOf(await sign({ ...base, contentLengthBytes: 5 })).includes(
        'x-goog-content-length-range',
      ),
    );
    assert.ok(!signedOf(await sign(base)).includes('x-goog-content-length-range'));
  });
});

describe('errors', () => {
  test('[bucket-t151] maps the errors of the library by status, then by socket code', () => {
    const bucket = BucketGcs.create('errors').configure({ name: 'x' }).attach();
    const cases: [unknown, abstract new (...args: never[]) => object][] = [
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
      [apiError(503), BucketQuotaError],
      [apiError(500), BucketStorageError],
      [apiError(502), BucketStorageError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
      [apiError(400), BucketStorageError],
      [new Error('weird'), BucketStorageError],
    ];
    for (const [error, cls] of cases) {
      assert.ok(bucket.mapError(error, 'get') instanceof cls);
    }
  });
  test('[bucket-t152] the time limit of the library is BucketTimeoutError, never unavailable', () => {
    const bucket = BucketGcs.create('timeouts').configure({ name: 'x' }).attach();
    const cases: unknown[] = [
      // gaxios: the DOMException of its AbortSignal.timeout, by name.
      Object.assign(new Error('The operation was aborted due to timeout'), {
        code: 'TimeoutError',
      }),
      // teeny-request: the idle timer of a stream.
      Object.assign(new Error('network timeout at: http://x'), {
        name: 'AbortError',
        type: 'request-timeout',
        code: 'ETIMEDOUT',
      }),
    ];
    for (const error of cases) {
      assert.ok(bucket.mapError(error, 'get') instanceof BucketTimeoutError);
    }
    const lost = Object.assign(new Error('connect'), { code: 'ETIMEDOUT' });
    assert.ok(bucket.mapError(lost, 'get') instanceof BucketUnavailableError);
  });
});

// The suite runs when BUCKET_GCS_API_ENDPOINT is set, with _PROJECT_ID and _NAME (locally
// fake-gcs-server, ly-fake-gcs: http://localhost:34443, bucket leyyo-test); skipped otherwise.
// Links need a service account key, so they run only with GOOGLE_APPLICATION_CREDENTIALS.
const env = testTool.envOf('BUCKET_GCS');
const apiEndpoint = env['apiEndpoint'];
describe.skipIf(apiEndpoint === undefined)('suite', () => {
  vitestKit.useRealRun({
    package: '@leyyo/bucket-gcs',
    target: 'fake-gcs-server (fsouza/fake-gcs-server:latest)',
    kind: 'emulator',
  });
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
    gaps: { 'bucket-t364': 'fake-gcs-server ignores ifGenerationMatch on a copy; GCS keeps it' },
    ...(process.env['GOOGLE_APPLICATION_CREDENTIALS'] === undefined ? {} : { fetchLink: fetch }),
  });
});

describe.skipIf(apiEndpoint === undefined)('multipart by compose', () => {
  vitestKit.useRealRun({
    package: '@leyyo/bucket-gcs',
    target: 'fake-gcs-server (fsouza/fake-gcs-server:latest)',
    kind: 'emulator',
  });
  const opened: BucketGcs[] = [];
  afterAll(async () => {
    await Promise.all(opened.map((b) => b.close()));
  });

  const attach = (name: string): BucketGcs =>
    BucketGcs.create(name)
      .configure({
        name: env['name'] ?? 'leyyo-test',
        prefix: `compose-${String(Date.now())}`,
        shouldCreate: true,
        projectId: env['projectId'] ?? 'leyyo-test',
        apiEndpoint,
      })
      .attach();
  const open = async (name: string): Promise<BucketGcs> => {
    const bucket = attach(name);
    opened.push(bucket);
    await bucket.connect();
    return bucket;
  };

  test('[bucket-t303] more than 32 parts are composed in chained steps, in the order of their numbers', async () => {
    const bucket = await open('compose-chain');
    const upload = await bucket.startMultipart('chain.txt', { contentType: 'text/plain' });
    const count = 70;
    const numbers = Array.from({ length: count }, (_, index) => index + 1).reverse();
    const parts = [];
    for (const number of numbers) {
      parts.push(
        await bucket.putPart(upload, number, new TextEncoder().encode(`${String(number)},`)),
      );
    }
    parts.sort((a, b) => a.partNumber - b.partNumber);
    await bucket.completeMultipart(upload, parts);
    const read = new TextDecoder().decode(await bucket.read('chain.txt'));
    assert.equal(
      read,
      Array.from({ length: count }, (_, index) => `${String(index + 1)},`).join(''),
    );
    testMatch.like(await bucket.stat('chain.txt'), { contentType: 'text/plain' });
    // Only the object is left: the parts and the steps are deleted.
    const listed = await bucket.list({ limit: 100 });
    assert.deepEqual(
      listed.items.map((i) => i.key),
      ['chain.txt'],
    );
    const [rest] = await bucket.native
      .bucket(env['name'] ?? 'leyyo-test')
      .getFiles({ prefix: `${String(bucket.prefix)}/.leyyo-parts/` });
    assert.equal(rest.length, 0);
    await bucket.delete('chain.txt');
  }, 60_000);

  test('[bucket-t304] the part objects of an open upload are never listed; an id of something else is BucketInputError', async () => {
    const bucket = await open('compose-hidden');
    const upload = await bucket.startMultipart('hidden.txt');
    await bucket.putPart(upload, 1, new TextEncoder().encode('x'));
    const listed = await bucket.list({ limit: 100, delimiter: '/' });
    assert.deepEqual(listed.items, []);
    assert.deepEqual(listed.prefixes, []);
    await assert.rejects(
      bucket.putPart({ ...upload, uploadId: '../other' }, 1, new TextEncoder().encode('x')),
      BucketInputError,
    );
    await bucket.abortMultipart(upload);
    await assert.rejects(
      bucket.putPart(upload, 1, new TextEncoder().encode('x')),
      BucketObjectNotFoundError,
    );
  });
});

describe('config', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[bucket-t153] the main bucket reads BUCKET_GCS_*, another name its own keys', () => {
    vi.stubEnv('BUCKET_GCS_NAME', 'files');
    vi.stubEnv('BUCKET_GCS_PROJECT_ID', 'acme');
    vi.stubEnv('BUCKET_GCS_API_ENDPOINT', 'https://gcs:4443');
    vi.stubEnv('BUCKET_GCS_AVATARS_NAME', 'avatars');
    vi.stubEnv('BUCKET_GCS_AVATARS_PROJECT_ID', 'other');
    vi.stubEnv('BUCKET_GCS_AVATARS_PREFIX', 'tenants/acme');
    vi.stubEnv('BUCKET_GCS_AVATARS_REQUEST_TIMEOUT_MS', '2000');
    const main = BucketGcs.create().configure(BUCKET_GCS_CONFIG).attach();
    const avatars = BucketGcs.create('avatars').configure(BUCKET_GCS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      name: 'files',
      projectId: 'acme',
      apiEndpoint: 'https://gcs:4443',
    });
    testMatch.like(avatars.$leyyo.options(), {
      name: 'avatars',
      projectId: 'other',
      requestTimeoutMs: 2000,
    });
    assert.equal(avatars.prefix, 'tenants/acme');
  });

  test('[bucket-t154] the variables of the Google libraries are aliases', () => {
    vi.stubEnv('BUCKET_GCS_NAME', 'files');
    vi.stubEnv('BUCKET_GCS_PROJECT_ID', undefined);
    vi.stubEnv('BUCKET_GCS_API_ENDPOINT', undefined);
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'from-google');
    vi.stubEnv('STORAGE_EMULATOR_HOST', 'localhost:4443');
    const main = BucketGcs.create().configure(BUCKET_GCS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      projectId: 'from-google',
      apiEndpoint: 'localhost:4443',
    });
    testMatch.like(clientOptionsOf(main), { apiEndpoint: 'http://localhost:4443' });
  });

  test('[bucket-t155] the credential fields of @leyyo/cloud-gcp are read under BUCKET_GCS_*', () => {
    vi.stubEnv('BUCKET_GCS_NAME', 'files');
    vi.stubEnv('BUCKET_GCS_CREDENTIALS_JSON', '{"type":"service_account"}');
    vi.stubEnv('BUCKET_GCS_IMPERSONATE_SERVICE_ACCOUNT', 'sa@p.iam.gserviceaccount.com');
    const main = BucketGcs.create().configure(BUCKET_GCS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      credentialsJson: '{"type":"service_account"}',
      impersonateServiceAccount: 'sa@p.iam.gserviceaccount.com',
    });
  });
});

describe('sealed fields', () => {
  test('[bucket-t156] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketGcsConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, [
      'apiEndpoint',
      'credentialsJson',
      'impersonateServiceAccount',
      'name',
      'prefix',
      'projectId',
      'shouldCreate',
    ]);
  });
});

describe('reads', () => {
  test('[bucket-t157] the bytes are read from the generation of the metadata, so an overwrite in between never mixes them', async () => {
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
        ): Promise<{ info: { size: number }; body: ReadableStream<Uint8Array> }>;
      }
    ).readObject(fake, 'a.txt');
    const chunks: Uint8Array[] = [];
    for await (const chunk of object.body) {
      chunks.push(chunk);
    }
    assert.equal(asked.at(-1), '7');
    assert.equal(object.info.size, 2);
    assert.equal(Buffer.concat(chunks).toString(), 'v7');
  });
});

describe('time limits (dsr.10.3)', () => {
  /** Writes `body` through `writeObject` with a fake storage whose upload stream is `sink`. */
  async function writeTo(bucket: BucketGcs, sink: Writable, body: Readable): Promise<string> {
    const fake = {
      bucket: () => ({
        file: () => ({ createWriteStream: () => sink, metadata: { etag: 'e' } }),
      }),
    } as unknown as Storage;
    return (
      bucket as unknown as {
        writeObject(native: Storage, key: string, write: object): Promise<string>;
      }
    ).writeObject(fake, 'a.txt', {
      // A driver gets every stream body as a web stream.
      body: Readable.toWeb(body),
      contentType: 'text/plain',
      metadata: {},
      canOverwrite: true,
    });
  }

  /** A source that gives `count` chunks, one every `gapMs`. */
  function slowSource(count: number, gapMs: number): Readable {
    return Readable.from(
      (async function* () {
        for (let index = 0; index < count; index++) {
          await new Promise((resolve) => setTimeout(resolve, gapMs));
          yield Buffer.from('x');
        }
      })(),
    );
  }

  test('[bucket-t158] without requestTimeoutMs the client has a 5-minute limit; 0 turns it off', () => {
    const plain = BucketGcs.create('limit-default').configure({ name: 'x' }).attach();
    testMatch.like(clientOptionsOf(plain), { timeout: 300_000 });
    const off = BucketGcs.create('limit-off')
      .configure({ name: 'x', requestTimeoutMs: 0 })
      .attach();
    testMatch.like(clientOptionsOf(off), { timeout: 0 });
  });

  test('[bucket-t159] an upload the storage stops taking, or never answers at its end, fails with BucketTimeoutError', async () => {
    const bucket = BucketGcs.create('limit-upload')
      .configure({ name: 'x', requestTimeoutMs: 100 })
      .attach();
    const stuck = new Writable({ write: () => undefined });
    const silent = new Writable({
      write: (_chunk, _encoding, callback) => {
        callback();
      },
      final: () => undefined,
    });
    for (const sink of [stuck, silent]) {
      const error = await testTool.rejectionOf(
        writeTo(
          bucket,
          sink,
          Readable.from(Array.from({ length: 64 }, () => Buffer.alloc(65_536))),
        ),
      );
      assert.ok(bucket.mapError(error, 'put') instanceof BucketTimeoutError);
    }
  });

  test('[bucket-t160] a source slower than the limit is not cut', async () => {
    const bucket = BucketGcs.create('limit-slow')
      .configure({ name: 'x', requestTimeoutMs: 100 })
      .attach();
    const taken: Buffer[] = [];
    const sink = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        taken.push(chunk);
        callback();
      },
    });
    assert.equal(await writeTo(bucket, sink, slowSource(4, 60)), 'e');
    assert.equal(Buffer.concat(taken).toString(), 'xxxx');
  });

  /** A storage that has the bucket; after `mute()` it answers no call, or stalls in a body. */
  async function mutingServer(): Promise<{
    endpoint: string;
    mute(how: 'all' | 'body'): void;
    close(): Promise<void>;
  }> {
    let muted: 'none' | 'all' | 'body' = 'none';
    const server = createServer((request, response) => {
      request.resume();
      if (muted === 'all') {
        return;
      }
      if ((request.url ?? '').includes('alt=media')) {
        response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '4096' });
        response.write(Buffer.alloc(1024));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ name: 'x', size: '4096', generation: '1', etag: 'e' }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    return {
      endpoint: `http://127.0.0.1:${String(port)}`,
      mute: (how) => {
        muted = how;
      },
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  test('[bucket-t353] a storage that goes silent fails every call with BucketTimeoutError within requestTimeoutMs', async () => {
    const server = await mutingServer();
    const bucket = BucketGcs.create('limit-mute')
      .configure({
        name: 'x',
        projectId: 'p',
        apiEndpoint: server.endpoint,
        requestTimeoutMs: 200,
      })
      .attach();
    try {
      await bucket.connect();
      const upload = { key: 'a.bin', uploadId: '00000000-0000-4000-8000-000000000000' };
      server.mute('all');
      const bytes = new TextEncoder().encode('x');
      const calls: Record<string, () => Promise<unknown>> = {
        ping: () => bucket.ping(),
        stat: () => bucket.stat('a.bin'),
        get: () => bucket.get('a.bin'),
        list: () => bucket.list({}),
        put: () => bucket.put('a.bin', bytes),
        copy: () => bucket.copy('a.bin', 'b.bin'),
        delete: () => bucket.delete('a.bin'),
        startMultipart: () => bucket.startMultipart('a.bin'),
        putPart: () => bucket.putPart(upload, 1, bytes),
        abortMultipart: () => bucket.abortMultipart(upload),
      };
      await Promise.all(
        Object.entries(calls).map(async ([name, call]) => {
          const startedAt = Date.now();
          assert.ok((await testTool.rejectionOf(call())) instanceof BucketTimeoutError, name);
          assert.ok(Date.now() - startedAt < 2000, name);
        }),
      );
    } finally {
      await bucket.close();
      await server.close();
    }
  });

  test('[bucket-t354] a download whose body stalls fails with BucketTimeoutError; the timeout of .native() is the limit without requestTimeoutMs', async () => {
    const server = await mutingServer();
    const bucket = BucketGcs.create('limit-body')
      .configure({ name: 'x', projectId: 'p', apiEndpoint: server.endpoint })
      .native({ timeout: 200 })
      .attach();
    try {
      await bucket.connect();
      server.mute('body');
      const object = await bucket.get('a.bin');
      const reading = (async () => {
        for await (const chunk of object.body) {
          assert.ok(chunk.byteLength > 0);
        }
      })();
      assert.ok((await testTool.rejectionOf(reading)) instanceof BucketTimeoutError);
      server.mute('all');
      assert.ok((await testTool.rejectionOf(bucket.stat('a.bin'))) instanceof BucketTimeoutError);
    } finally {
      await bucket.close();
      await server.close();
    }
  });
});

test('[bucket-t366] a create-only put whose answer was lost is not a conflict with itself after the retry of the library; the same bytes of another writer are one', async () => {
  for (const stored of ['own', 'other']) {
    const state = { puts: 0, metadata: {} as Record<string, string> };
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (c: Buffer) => chunks.push(c));
      request.on('end', () => {
        if (request.method === 'POST') {
          state.puts += 1;
          if (state.puts === 1) {
            const sent = /\{.*\}/.exec(Buffer.concat(chunks).toString('utf8'))?.[0] ?? '{}';
            state.metadata = (JSON.parse(sent) as { metadata: Record<string, string> }).metadata;
            if (stored === 'other') {
              state.metadata = { owner: 'me' };
            }
            // The object is stored; the answer never arrives.
            request.socket.destroy();
            return;
          }
          response
            .writeHead(412, { 'content-type': 'application/json' })
            .end('{"error":{"code":412,"message":"conditionNotMet"}}');
          return;
        }
        const md5Hash = createHash('md5').update('locked').digest('base64');
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ name: 'lock', etag: 'e1', md5Hash, metadata: state.metadata }));
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      const bucket = BucketGcs.create(`lossy-${stored}`)
        .configure({ name: 'x', projectId: 'p', apiEndpoint: `http://127.0.0.1:${String(port)}` })
        .attach();
      await bucket.connect();
      const put = bucket.put('lock', 'locked', {
        canOverwrite: false,
        metadata: { owner: 'me' },
      });
      if (stored === 'own') {
        assert.equal((await put).etag, 'e1');
        testMatch.same((await bucket.stat('lock')).metadata, { owner: 'me' });
      } else {
        await assert.rejects(put, BucketConflictError);
      }
      assert.equal(state.puts, 2);
      await bucket.close();
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      });
    }
  }
});
