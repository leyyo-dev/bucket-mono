import { afterAll, afterEach, describe, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { strict as assert } from 'node:assert';
import {
  config,
  DeveloperError,
  envSource,
  registry,
  Sealed,
  type SourceOpened,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketQuotaError,
  BucketRangeError,
  BucketReportedError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
  type BucketLinkRequest,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket-testing';
import { BUCKET_S3_CONFIG, BucketS3, BucketS3Config, type BucketS3Options } from '@leyyo/bucket-s3';
import { s3 } from '@leyyo/bucket-s3/sdk';
import { vitestKit } from '@leyyo/test/vitest';

afterAll(() => {
  buckets.$testReset();
});

/** The client config a bucket builds when it opens. */
function clientConfigOf(bucket: BucketS3): Record<string, unknown> {
  return (bucket as unknown as { _configOf(): Record<string, unknown> })._configOf();
}

/** An error as the SDK throws it: a name and the HTTP status. */
function sdkError(name: string, status?: number): Error {
  return Object.assign(new Error(name), {
    name,
    ...(status === undefined ? {} : { $metadata: { httpStatusCode: status } }),
  });
}

/** The protected signing of a driver, called with a client of the test's own. */
interface LinkSigner<N> {
  signLink(native: N, key: string, request: BucketLinkRequest): Promise<string>;
}

const OPTIONS: BucketS3Options = {
  name: 'x',
  endpoint: 'http://localhost:9000',
  region: 'us-east-1',
};

describe('setup', () => {
  test('[bucket-t184] .configure() is required, and the generic driver needs an endpoint', async () => {
    assert.equal(
      testTool.codeOf(() => BucketS3.create('a').attach()),
      'leyyo.bucket.missing-options',
    );
    const bucket = BucketS3.create('b').configure({ name: 'x' }).attach();
    const error = await testTool.rejectionOf(bucket.connect());
    assert.equal(
      error instanceof DeveloperError ? error.code : undefined,
      'leyyo.bucket.invalid-options',
    );
  });

  test('[bucket-t185] the preset, .native() over it and the options over both', () => {
    const bucket = BucketS3.create('preset')
      .configure({ ...OPTIONS, region: 'eu-1', accessKeyId: 'id', secretAccessKey: 'secret' })
      .native({ maxAttempts: 2 })
      .attach();
    assert.equal(bucket.tech, 's3');
    testMatch.like(clientConfigOf(bucket), {
      endpoint: 'http://localhost:9000',
      region: 'eu-1',
      maxAttempts: 2,
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  });

  test('[bucket-t186] the keys reach the client through a provider of @leyyo/cloud-aws; none without them', async () => {
    const keyed = BucketS3.create('keyed')
      .configure({ ...OPTIONS, accessKeyId: 'id', secretAccessKey: 'secret' })
      .attach();
    const credentials = clientConfigOf(keyed)['credentials'] as () => Promise<unknown>;
    testMatch.same(await credentials(), { accessKeyId: 'id', secretAccessKey: 'secret' });
    const chained = BucketS3.create('chained').configure(OPTIONS).attach();
    assert.equal('credentials' in clientConfigOf(chained), false);
  });

  test('[bucket-t187] half a key pair fails at connect with a developer error', async () => {
    const bucket = BucketS3.create('half')
      .configure({ ...OPTIONS, accessKeyId: 'id' })
      .attach();
    const error = await testTool.rejectionOf(bucket.connect());
    assert.equal(
      error instanceof DeveloperError ? error.code : undefined,
      'leyyo.cloud.aws.partial-credentials',
    );
  });
});

describe('links', () => {
  test('[bucket-t277] a put link signs Content-Length when it binds a size, and only then', async () => {
    const bucket = BucketS3.create('sized').configure(OPTIONS).attach();
    const client = new s3.S3Client({
      endpoint: 'http://localhost:9000',
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
    });
    const sign = (request: BucketLinkRequest): Promise<string> =>
      (bucket as unknown as LinkSigner<s3.S3Client>).signLink(client, 'a.bin', request);
    const base = { method: 'put', expiresInSeconds: 60, contentType: 'text/plain' } as const;
    const signedOf = (url: string): string | null =>
      new URL(url).searchParams.get('X-Amz-SignedHeaders');
    assert.equal(
      signedOf(await sign({ ...base, contentLengthBytes: 5 })),
      'content-length;content-type;host',
    );
    assert.equal(signedOf(await sign(base)), 'content-type;host');
  });
});

describe('errors', () => {
  test('[bucket-t188] maps the errors of the SDK by name, then by status, then by socket code', () => {
    const bucket = BucketS3.create('errors').configure(OPTIONS).attach();
    const cases: [unknown, abstract new (...args: never[]) => object][] = [
      [sdkError('NoSuchKey', 404), BucketObjectNotFoundError],
      [sdkError('NoSuchBucket', 404), BucketNotFoundError],
      [sdkError('PreconditionFailed', 412), BucketConflictError],
      [sdkError('InvalidRange', 416), BucketRangeError],
      [sdkError('SignatureDoesNotMatch', 403), BucketAuthenticationError],
      [sdkError('SlowDown', 503), BucketQuotaError],
      [sdkError('SlowDownWrite', 503), BucketQuotaError],
      [sdkError('ThrottlingException', 400), BucketQuotaError],
      [sdkError('Unknown', 429), BucketQuotaError],
      [sdkError('RequestTimeout', 400), BucketTimeoutError],
      [sdkError('Unknown', 403), BucketAuthenticationError],
      [sdkError('Unknown', 500), BucketStorageError],
      [sdkError('InternalError', 500), BucketStorageError],
      [sdkError('ServiceUnavailable', 503), BucketQuotaError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
      [Object.assign(new Error('dns'), { code: 'EAI_AGAIN' }), BucketUnavailableError],
      [sdkError('Weird'), BucketStorageError],
    ];
    for (const [error, cls] of cases) {
      assert.ok(bucket.mapError(error, 'get') instanceof cls);
    }
  });
});

describe('multipart', () => {
  /**
   * A storage that fails every completion with a 500 `InternalError`, as the Ceph Object Gateway
   * does for an upload that was aborted and for one another completion holds; `ListParts` answers
   * `parts`: 404 `NoSuchUpload` for an upload that is gone, 200 for one that is there.
   */
  async function completionServer(
    parts: 200 | 404,
  ): Promise<{ endpoint: string; close(): Promise<void> }> {
    const xml = (body: string): string => `<?xml version="1.0" encoding="UTF-8"?>${body}`;
    const server = createServer((request, response) => {
      const url = request.url ?? '';
      request.resume();
      if (request.method === 'HEAD') {
        response.writeHead(200).end();
      } else if (request.method === 'POST' && url.includes('uploads')) {
        response
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            xml(
              '<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>',
            ),
          );
      } else if (request.method === 'POST') {
        response
          .writeHead(500, { 'content-type': 'application/xml' })
          .end(
            xml(
              '<Error><Code>InternalError</Code><Message>This multipart completion is already in progress</Message></Error>',
            ),
          );
      } else if (parts === 404) {
        response
          .writeHead(404, { 'content-type': 'application/xml' })
          .end(xml('<Error><Code>NoSuchUpload</Code></Error>'));
      } else {
        response
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(xml('<ListPartsResult><UploadId>u1</UploadId></ListPartsResult>'));
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    return {
      endpoint: `http://127.0.0.1:${String(port)}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  test('[bucket-t331] a completion that fails with InternalError is BucketObjectNotFoundError when the upload is gone, BucketStorageError while it is there', async () => {
    for (const [parts, cls] of [
      [404, BucketObjectNotFoundError],
      [200, BucketStorageError],
    ] as const) {
      const server = await completionServer(parts);
      try {
        const bucket = BucketS3.create(`completion-${String(parts)}`)
          .configure({
            ...OPTIONS,
            endpoint: server.endpoint,
            forcePathStyle: true,
            accessKeyId: 'id',
            secretAccessKey: 'secret',
          })
          .native({ maxAttempts: 1 })
          .attach();
        await bucket.connect();
        const upload = await bucket.startMultipart('parts/gone.txt');
        const error = await testTool.rejectionOf(
          bucket.completeMultipart(upload, [{ partNumber: 1, etag: 'e1', sizeBytes: 1 }]),
        );
        assert.ok(error instanceof cls);
        await bucket.close();
      } finally {
        await server.close();
      }
    }
  });
});

// The suite runs when BUCKET_S3_ENDPOINT is set, with _NAME, _REGION, _ACCESS_KEY_ID,
// _SECRET_ACCESS_KEY and _FORCE_PATH_STYLE (locally MinIO, ly-minio); skipped otherwise. The
// generic driver checks the target before a put with canOverwrite: false.
const env = testTool.envOf('BUCKET_S3');
const endpoint = env['endpoint'];
/**
 * What a run is recorded against: the catalog's MinIO (`ly-minio`: port 39000 on this machine,
 * `ly-minio:9000` inside the stack) when the endpoint is its address, and any other
 * S3-compatible server by its host alone (no path, query or credentials).
 */
const REAL_RUN = ((): { target: string; kind: 'container' | 'server' } => {
  const url = endpoint !== undefined && URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname ?? '');
  if ((isLocal && url?.port === '39000') || url?.host === 'ly-minio:9000') {
    return {
      target: 'MinIO RELEASE.2026-08-04T00-00-00Z (pgsty/minio:RELEASE.2026-08-04T00-00-00Z)',
      kind: 'container',
    };
  }
  return { target: `S3-compatible server (${url?.host ?? 'unknown host'})`, kind: 'server' };
})();
describe.skipIf(endpoint === undefined)('suite', () => {
  vitestKit.useRealRun({ package: '@leyyo/bucket-s3', ...REAL_RUN });
  bucketSuite(3, {
    attach: (name, prefix) =>
      BucketS3.create(name)
        .configure({
          name: env['name'] ?? 'leyyo-test',
          prefix,
          shouldCreate: true,
          endpoint,
          region: env['region'],
          accessKeyId: env['accessKeyId'],
          secretAccessKey: env['secretAccessKey'],
          forcePathStyle: env['forcePathStyle'] !== 'false',
        })
        .attach(),
    fetchLink: fetch,
  });
});

describe('config', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[bucket-t189] the main bucket reads BUCKET_S3_*, another name its own keys', () => {
    vi.stubEnv('BUCKET_S3_NAME', 'files');
    vi.stubEnv('BUCKET_S3_ENDPOINT', 'https://s3:9000');
    vi.stubEnv('BUCKET_S3_FORCE_PATH_STYLE', 'true');
    vi.stubEnv('BUCKET_S3_AVATARS_NAME', 'avatars');
    vi.stubEnv('BUCKET_S3_AVATARS_ENDPOINT', 'https://other:9000');
    vi.stubEnv('BUCKET_S3_AVATARS_SECRET_ACCESS_KEY', 'secret');
    vi.stubEnv('BUCKET_S3_AVATARS_PREFIX', 'tenants/acme');
    const main = BucketS3.create().configure(BUCKET_S3_CONFIG).attach();
    const avatars = BucketS3.create('avatars').configure(BUCKET_S3_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      name: 'files',
      endpoint: 'https://s3:9000',
      forcePathStyle: true,
    });
    testMatch.like(avatars.$leyyo.options(), {
      name: 'avatars',
      endpoint: 'https://other:9000',
      secretAccessKey: 'secret',
    });
    assert.equal(avatars.prefix, 'tenants/acme');
  });
});

describe.skipIf(endpoint === undefined)('links on the server', () => {
  vitestKit.useRealRun({ package: '@leyyo/bucket-s3', ...REAL_RUN });
  // Read while collecting: the config tests stub and clear the keys.
  const server: BucketS3Options = {
    name: env['name'] ?? 'leyyo-test',
    prefix: `leyyo-links/${String(process.pid)}-${String(Date.now())}`,
    shouldCreate: true,
    endpoint,
    region: env['region'],
    accessKeyId: env['accessKeyId'],
    secretAccessKey: env['secretAccessKey'],
    forcePathStyle: env['forcePathStyle'] !== 'false',
  };

  test('[bucket-t190] a put link binds the media type; a get link answers as an attachment', async () => {
    const bucket = BucketS3.create('links').configure(server).attach();
    await bucket.connect();
    try {
      const put = await bucket.signUrl('page.html', { method: 'put' });
      const body = new TextEncoder().encode('<script>alert(1)</script>');
      const html = await fetch(put, {
        method: 'PUT',
        body,
        headers: { 'content-type': 'text/html' },
      });
      assert.equal(html.status, 403);
      const bytes = await fetch(put, {
        method: 'PUT',
        body,
        headers: { 'content-type': 'application/octet-stream' },
      });
      assert.ok(bytes.status < 300);
      const get = await fetch(await bucket.signUrl('page.html'));
      assert.equal(get.headers.get('content-disposition'), 'attachment');
      await get.arrayBuffer();
      await bucket.delete('page.html');
    } finally {
      await bucket.close();
    }
  });
});

describe('sealed fields', () => {
  test('[bucket-t191] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketS3Config, { def: registry.get(Sealed) })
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

  test('[bucket-t192] the access key is a secret: its key leaves the environment after the load', () => {
    vi.stubEnv('BUCKET_S3_NAME', 'files');
    vi.stubEnv('BUCKET_S3_ACCESS_KEY_ID', 'id');
    vi.stubEnv('BUCKET_S3_SECRET_ACCESS_KEY', 'secret');
    const bucket = BucketS3.create().configure(BUCKET_S3_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(bucket.$leyyo.options(), { accessKeyId: 'id', secretAccessKey: 'secret' });
    assert.equal(process.env['BUCKET_S3_ACCESS_KEY_ID'], undefined);
    assert.equal(process.env['BUCKET_S3_SECRET_ACCESS_KEY'], undefined);
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });
});

describe('create-only writes', () => {
  /**
   * A storage with `If-None-Match` whose first PUT is stored but its answer lost, so the SDK sends
   * it again: `stored` is what it holds then, that PUT or the same bytes of another writer.
   */
  async function lossyServer(stored: 'own' | 'other'): Promise<{
    endpoint: string;
    readonly puts: number;
    close(): Promise<void>;
  }> {
    const state = { puts: 0, etag: '', headers: {} as Record<string, string> };
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (c: Buffer) => chunks.push(c));
      request.on('end', () => {
        if (request.method === 'HEAD') {
          const isMissing = state.etag === '' && request.url?.includes('lock') === true;
          response
            .writeHead(
              isMissing ? 404 : 200,
              isMissing ? {} : { etag: `"${state.etag}"`, ...state.headers },
            )
            .end();
          return;
        }
        state.puts += 1;
        if (state.puts === 1) {
          state.etag = createHash('md5').update(Buffer.concat(chunks)).digest('hex');
          for (const [name, value] of Object.entries(request.headers)) {
            if (name.startsWith('x-amz-meta-')) {
              const isToken = name !== 'x-amz-meta-owner';
              state.headers[name] = stored === 'other' && isToken ? 'another' : String(value);
            }
          }
          request.socket.destroy();
          return;
        }
        response
          .writeHead(412, { 'content-type': 'application/xml' })
          .end('<Error><Code>PreconditionFailed</Code></Error>');
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    return {
      endpoint: `http://127.0.0.1:${String(port)}`,
      get puts() {
        return state.puts;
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

  test('[bucket-t365] a create-only put whose answer was lost is not a conflict with itself after the retry of the SDK; the same bytes of another writer are one', async () => {
    for (const stored of ['own', 'other'] as const) {
      const server = await lossyServer(stored);
      try {
        const bucket = BucketS3.create(`lossy-${stored}`)
          .configure({
            name: 'x',
            endpoint: server.endpoint,
            forcePathStyle: true,
            accessKeyId: 'id',
            secretAccessKey: 'secret',
          })
          .attach();
        await bucket.connect();
        const put = bucket.put('lock', 'locked', {
          canOverwrite: false,
          metadata: { owner: 'me' },
        });
        if (stored === 'own') {
          assert.equal((await put).etag, createHash('md5').update('locked').digest('hex'));
          // What tells the own write is no metadata of the caller.
          testMatch.same((await bucket.stat('lock')).metadata, { owner: 'me' });
        } else {
          await assert.rejects(put, BucketConflictError);
        }
        assert.equal(server.puts, 2);
        await bucket.close();
      } finally {
        await server.close();
      }
    }
  });
});

describe('time limits (dsr.10.3)', () => {
  /** A server that takes every request and never answers it. */
  async function silentServer(): Promise<{ endpoint: string; close(): Promise<void> }> {
    const server = createServer(() => undefined);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    return {
      endpoint: `http://127.0.0.1:${String(port)}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  test('[bucket-t193] without requestTimeoutMs the socket and the connect have a 5-minute limit; 0 turns it off', () => {
    const plain = BucketS3.create('limit-default').configure(OPTIONS).attach();
    testMatch.like(clientConfigOf(plain), {
      requestHandler: { connectionTimeout: 300_000, socketTimeout: 300_000 },
    });
    const off = BucketS3.create('limit-off')
      .configure({ ...OPTIONS, requestTimeoutMs: 0 })
      .attach();
    testMatch.like(clientConfigOf(off), {
      requestHandler: { connectionTimeout: 0, socketTimeout: 0 },
    });
  });

  test('[bucket-t194] a storage that never answers fails the call with BucketTimeoutError', async () => {
    const server = await silentServer();
    try {
      const bucket = BucketS3.create('limit-silent')
        .configure({
          ...OPTIONS,
          endpoint: server.endpoint,
          forcePathStyle: true,
          accessKeyId: 'id',
          secretAccessKey: 'secret',
          requestTimeoutMs: 200,
        })
        .native({ maxAttempts: 1 })
        .attach();
      const error = await testTool.rejectionOf(bucket.connect());
      assert.ok(error instanceof BucketTimeoutError);
    } finally {
      await server.close();
    }
  });

  /**
   * A storage that answers a head of the bucket at once, then sends the headers of every other
   * call and trickles its body a byte every 50 ms: forever for a list, for `getMs` for a get.
   */
  async function tricklingServer(
    getMs: number,
  ): Promise<{ endpoint: string; close(): Promise<void> }> {
    const server = createServer((request, response) => {
      if (request.method === 'HEAD' && /^\/[^/]+\/?$/.test(request.url ?? '')) {
        response.writeHead(200).end();
        return;
      }
      const isGet = request.method === 'GET' && !(request.url ?? '').includes('list-type');
      response.writeHead(200, {
        'content-type': isGet ? 'application/octet-stream' : 'application/xml',
      });
      response.write(isGet ? 'x' : '<?xml version="1.0" encoding="UTF-8"?>');
      const started = Date.now();
      const timer = setInterval(() => {
        if (isGet && Date.now() - started >= getMs) {
          clearInterval(timer);
          response.end('x');
          return;
        }
        response.write(isGet ? 'x' : ' ');
      }, 50);
      response.on('close', () => {
        clearInterval(timer);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    return {
      endpoint: `http://127.0.0.1:${String(port)}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  test('[bucket-t195] a storage that trickles the body of a list fails the call with BucketTimeoutError within the limit; the connection stays up', async () => {
    const server = await tricklingServer(0);
    try {
      const bucket = BucketS3.create('limit-trickle')
        .configure({
          ...OPTIONS,
          endpoint: server.endpoint,
          forcePathStyle: true,
          accessKeyId: 'id',
          secretAccessKey: 'secret',
          requestTimeoutMs: 300,
        })
        .native({ maxAttempts: 1 })
        .attach();
      await bucket.connect();
      const started = Date.now();
      const error = await testTool.rejectionOf(bucket.list({ prefix: 'a/' }));
      assert.ok(error instanceof BucketTimeoutError);
      assert.ok(Date.now() - started < 2000);
      await bucket.ping();
      await bucket.close();
    } finally {
      await server.close();
    }
  });

  test('[bucket-t196] the limit of a get ends with its headers: a body read longer than the limit is never cut', async () => {
    const server = await tricklingServer(800);
    try {
      const bucket = BucketS3.create('limit-get-body')
        .configure({
          ...OPTIONS,
          endpoint: server.endpoint,
          forcePathStyle: true,
          accessKeyId: 'id',
          secretAccessKey: 'secret',
          requestTimeoutMs: 300,
        })
        .native({ maxAttempts: 1 })
        .attach();
      await bucket.connect();
      const object = await bucket.get('a.bin');
      const chunks: Buffer[] = [];
      for await (const chunk of object.body) {
        chunks.push(chunk as Buffer);
      }
      assert.ok(Buffer.concat(chunks).length > 5);
      await bucket.close();
    } finally {
      await server.close();
    }
  });
});

describe('get bodies', () => {
  /** The protected read of a bucket, with a client that answers every send with `answer`. */
  function readOf(
    bucket: BucketS3,
    answer: Record<string, unknown>,
  ): (key: string) => Promise<{ info: { size?: number }; body: AsyncIterable<unknown> }> {
    const native = { send: () => Promise.resolve(answer) };
    const read = (
      bucket as unknown as {
        readObject(
          native: unknown,
          key: string,
        ): Promise<{ info: { size?: number }; body: AsyncIterable<unknown> }>;
      }
    ).readObject.bind(bucket);
    return (key) => read(native, key);
  }

  async function textOf(body: AsyncIterable<unknown>): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  test('[bucket-t228] a web ReadableStream body (fetch handler, edge runtimes) is taken as it is', async () => {
    const bucket = BucketS3.create('web-body').configure(OPTIONS).attach();
    const web = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hello '));
        controller.enqueue(new TextEncoder().encode('web'));
        controller.close();
      },
    });
    const object = await readOf(bucket, { Body: web, ContentLength: 9 })('a.txt');
    assert.equal(await textOf(object.body), 'hello web');
  });

  test('[bucket-t229] a Blob body is read too; a body of another kind fails with BucketStorageError', async () => {
    const bucket = BucketS3.create('blob-body').configure(OPTIONS).attach();
    const object = await readOf(bucket, { Body: new Blob(['blob body']), ContentLength: 9 })(
      'b.txt',
    );
    assert.equal(await textOf(object.body), 'blob body');
    const error = await testTool.rejectionOf(readOf(bucket, { Body: 'plain' })('c.txt'));
    assert.ok(error instanceof BucketReportedError);
    assert.equal(error.params['kind'], 'BucketStorageError');
  });
});

describe('hooks', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
  });

  test('[bucket-t312] a config is told by its section and the origin of each key, never a value; .native(...) only by hasNative', async () => {
    // No storage: the client is not created, only the base's open, check and close run.
    const proto = BucketS3.prototype as unknown as Record<
      'open' | 'shut' | 'checkBucket',
      () => Promise<unknown>
    >;
    vi.spyOn(proto, 'open').mockResolvedValue({});
    vi.spyOn(proto, 'shut').mockResolvedValue(undefined);
    vi.spyOn(proto, 'checkBucket').mockResolvedValue(undefined);
    const opened: SourceOpened[] = [];
    buckets.hook({ opened: (e) => void opened.push(e) });
    const bucket = BucketS3.create()
      .configure(BUCKET_S3_CONFIG)
      .native({ customUserAgent: 'native-marker' })
      .attach();
    config.load({
      sources: [
        testTool.source({
          BUCKET_S3_NAME: 'config-bucket',
          BUCKET_S3_ENDPOINT: 'https://config-host:9000',
          BUCKET_S3_ACCESS_KEY_ID: 'config-key-id',
          BUCKET_S3_SECRET_ACCESS_KEY: 'Foobar123!!',
        }),
      ],
    });
    await bucket.connect();
    await bucket.close();
    await testTool.settle(0);
    testMatch.like(opened[0], { given: 'config', hasNative: true });
    assert.ok((opened[0]?.config?.keys.length ?? 0) > 0);
    const info = JSON.stringify(opened[0]?.config);
    for (const value of ['config-bucket', 'config-host', 'config-key-id', 'Foobar123']) {
      assert.ok(!info.includes(value), value);
    }
    assert.ok(!JSON.stringify(opened).includes('native-marker'));
    assert.ok(!JSON.stringify(opened).includes('Foobar123'));
  });
});
