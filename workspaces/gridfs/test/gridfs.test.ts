import { Readable, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketObjectNotFoundError,
  BucketRangeError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket-testing';
import { documents } from '@leyyo/document';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { mongodb } from '@leyyo/document-mongodb/sdk';
import {
  BUCKET_GRIDFS_CONFIG,
  BucketGridfs,
  BucketGridfsConfig,
  type BucketGridfsOptions,
} from '@leyyo/bucket-gridfs';
import { vitestKit } from '@leyyo/test/vitest';

afterAll(() => {
  buckets.$testReset();
  documents.$testReset();
});

/** An error of the MongoDB server with its code. */
function serverError(code: number): Error {
  return new mongodb.MongoServerError({ code, errmsg: `code ${String(code)}` });
}

/** Removes the keys of the driver and of the store it falls back to. */
function clearKeys(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('BUCKET_GRIDFS_') || key.startsWith('DOCUMENT_MONGODB_')) {
      vi.stubEnv(key, undefined);
    }
  }
}

describe('setup', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t161] has no links: signUrl is a developer error', async () => {
    const bucket = BucketGridfs.create('links')
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'x', name: 'files' })
      .attach();
    assert.equal(bucket.hasLinks, false);
    const error = await testTool.rejectionOf(bucket.signUrl('a.txt'));
    assert.ok(error instanceof DeveloperError);
    testMatch.like(error, {
      code: 'leyyo.bucket.no-links',
      params: { connection: 'links', driver: 'gridfs' },
    });
  });

  test('[bucket-t162] the store exists only while the bucket is open', () => {
    const bucket = BucketGridfs.create('store')
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'x', name: 'files' })
      .attach();
    assert.throws(() => bucket.store, DeveloperError);
  });

  test('[bucket-t327] sweep refuses an age or a limit that is not a whole number above 0, and runs only while open', async () => {
    const bucket = BucketGridfs.create('sweep-options')
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'x', name: 'files' })
      .attach();
    for (const [options, field] of [
      [{ maxAgeMs: 0 }, 'maxAgeMs'],
      [{ maxAgeMs: 1.5 }, 'maxAgeMs'],
      [{ limit: 0 }, 'limit'],
      [{ maxAgeMs: 1000, limit: -1 }, 'limit'],
    ] as const) {
      const error = await testTool.rejectionOf(bucket.sweep(options));
      assert.ok(error instanceof DeveloperError, field);
      testMatch.like(error, { code: 'leyyo.bucket.invalid-sweep', params: { field } });
    }
    const unopened = await testTool.rejectionOf(bucket.sweep());
    assert.ok(unopened instanceof DeveloperError);
    testMatch.like(unopened, { code: 'leyyo.bucket.not-open' });
  });

  test('[bucket-t163] a server that cannot be reached fails the start with BucketUnavailableError', async () => {
    const bucket = BucketGridfs.create('unreachable')
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'x', name: 'files' })
      .native({ serverSelectionTimeoutMS: 300, connectTimeoutMS: 300 })
      .attach();
    const error = await testTool.rejectionOf(bucket.connect());
    assert.ok(error instanceof BucketUnavailableError);
    testMatch.like(error, {
      params: { connection: 'unreachable', driver: 'gridfs', op: 'connect' },
    });
    assert.equal(bucket.isConnected, false);
  }, 20_000);

  test('[bucket-t164] a negative or fractional maxListScan stops the start before MongoDB is called', async () => {
    for (const [name, maxListScan] of [
      ['scan-negative', -1],
      ['scan-fraction', 1.5],
    ] as const) {
      const bucket = BucketGridfs.create(name)
        .configure({ url: 'mongodb://127.0.0.1:1', database: 'x', name: 'files', maxListScan })
        .attach();
      const error = await testTool.rejectionOf(bucket.connect());
      assert.ok(error instanceof DeveloperError);
      testMatch.like(error, {
        code: 'leyyo.bucket.invalid-max-list-scan',
        params: { connection: name, driver: 'gridfs', maxListScan },
      });
      assert.equal(bucket.isConnected, false);
    }
  });
});

describe('errors', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t165] maps the errors of the driver by server code and by class', () => {
    const bucket = BucketGridfs.create('errors')
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'x', name: 'files' })
      .attach();
    const notFound = new mongodb.MongoRuntimeError('FileNotFound: file x was not found');
    notFound.code = 'ENOENT';
    const cases: [unknown, abstract new (...args: never[]) => object][] = [
      [serverError(11000), BucketConflictError],
      [serverError(18), BucketAuthenticationError],
      [serverError(13), BucketAuthenticationError],
      [serverError(50), BucketTimeoutError],
      [serverError(2), BucketStorageError],
      [new mongodb.MongoNetworkError('reset'), BucketUnavailableError],
      [new mongodb.MongoClientClosedError(), BucketUnavailableError],
      [notFound, BucketObjectNotFoundError],
      [new mongodb.MongoRuntimeError('other'), BucketStorageError],
      [new Error('weird'), BucketStorageError],
    ];
    for (const [error, cls] of cases) {
      assert.ok(bucket.mapError(error, 'get') instanceof cls);
    }
  });
  test('[bucket-t166] a timed-out socket or pool wait is BucketTimeoutError; a closed server is unavailable', () => {
    const bucket = BucketGridfs.create('timeouts')
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'x', name: 'files' })
      .attach();
    // The driver does not export the class of a pool wait that timed out; its name tells it.
    class MongoWaitQueueTimeoutError extends mongodb.MongoDriverError {
      override get name(): string {
        return 'MongoWaitQueueTimeoutError';
      }
    }
    const waited = new MongoWaitQueueTimeoutError('Timed out while checking out');
    const cases: [unknown, abstract new (...args: never[]) => object][] = [
      [new mongodb.MongoNetworkTimeoutError('socket timed out'), BucketTimeoutError],
      [waited, BucketTimeoutError],
      [new mongodb.MongoServerClosedError(), BucketUnavailableError],
    ];
    for (const [error, cls] of cases) {
      assert.ok(bucket.mapError(error, 'get') instanceof cls);
    }
  });
});

// The suite runs when BUCKET_GRIDFS_URL is set, with _DATABASE (locally ly-mongo:
// mongodb://127.0.0.1:57017/?directConnection=true, database leyyo_test); skipped otherwise.
const env = testTool.envOf('BUCKET_GRIDFS');
const url = env['url'];
const database = env['database'] ?? 'leyyo_test';
const bucketName = env['name'] ?? 'leyyo_test';

/** The options of a bucket on the test server. */
function serverOf(extra: Partial<BucketGridfsOptions> = {}): BucketGridfsOptions {
  return { url: url ?? '', database, name: bucketName, shouldCreate: true, ...extra };
}

describe.skipIf(url === undefined)('suite', () => {
  vitestKit.useRealRun({
    package: '@leyyo/bucket-gridfs',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
  bucketSuite(3, {
    attach: (name, prefix) => BucketGridfs.create(name).configure(serverOf({ prefix })).attach(),
  });
});

describe('config', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[bucket-t167] the main bucket reads BUCKET_GRIDFS_*, another name its own keys', () => {
    clearKeys();
    vi.stubEnv('BUCKET_GRIDFS_URL', 'mongodb://one');
    vi.stubEnv('BUCKET_GRIDFS_DATABASE', 'files_db');
    vi.stubEnv('BUCKET_GRIDFS_NAME', 'files');
    vi.stubEnv('BUCKET_GRIDFS_CHUNK_SIZE_BYTES', '1048576');
    vi.stubEnv('BUCKET_GRIDFS_REPORTS_URL', 'mongodb://two');
    vi.stubEnv('BUCKET_GRIDFS_REPORTS_DATABASE', 'reports_db');
    vi.stubEnv('BUCKET_GRIDFS_REPORTS_NAME', 'reports');
    vi.stubEnv('BUCKET_GRIDFS_REPORTS_PREFIX', 'tenants/acme');
    vi.stubEnv('BUCKET_GRIDFS_REPORTS_REQUEST_TIMEOUT_MS', '2000');
    const main = BucketGridfs.create().configure(BUCKET_GRIDFS_CONFIG).attach();
    const reports = BucketGridfs.create('reports').configure(BucketGridfsConfig).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(main.$leyyo.options(), {
      url: 'mongodb://one',
      database: 'files_db',
      name: 'files',
      chunkSizeBytes: 1_048_576,
    });
    testMatch.like(reports.$leyyo.options(), {
      url: 'mongodb://two',
      database: 'reports_db',
      name: 'reports',
      requestTimeoutMs: 2000,
    });
    assert.equal(reports.prefix, 'tenants/acme');
  });

  test('[bucket-t168] a key that is not set falls back to DOCUMENT_MONGODB_*; secrets never do', () => {
    clearKeys();
    vi.stubEnv('DOCUMENT_MONGODB_URL', 'mongodb://document');
    vi.stubEnv('DOCUMENT_MONGODB_DATABASE', 'shared_db');
    vi.stubEnv('DOCUMENT_MONGODB_USERNAME', 'ada');
    vi.stubEnv('DOCUMENT_MONGODB_PASSWORD', 'document-secret');
    vi.stubEnv('BUCKET_GRIDFS_URL', 'mongodb://own');
    vi.stubEnv('BUCKET_GRIDFS_NAME', 'files');
    const bucket = BucketGridfs.create().configure(BUCKET_GRIDFS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    const options = bucket.$leyyo.options();
    testMatch.like(options, {
      url: 'mongodb://own',
      database: 'shared_db',
      username: 'ada',
      name: 'files',
    });
    assert.equal(options.password, undefined);
  });

  test('[bucket-t169] the URL is required and never falls back', () => {
    clearKeys();
    vi.stubEnv('DOCUMENT_MONGODB_URL', 'mongodb://document');
    vi.stubEnv('BUCKET_GRIDFS_DATABASE', 'files_db');
    vi.stubEnv('BUCKET_GRIDFS_NAME', 'files');
    const bucket = BucketGridfs.create().configure(BUCKET_GRIDFS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    let error: unknown;
    try {
      bucket.$leyyo.options();
    } catch (e) {
      error = e;
    }
    assert.ok(error instanceof ConfigLoadError);
    const messages = error.items.map((i) => i.message).join('\n');
    assert.ok(messages.includes('BUCKET_GRIDFS_URL'));
    assert.ok(!messages.includes('BUCKET_GRIDFS_DATABASE'));
  });
});

describe('sharing an eager root (dsr.5.5)', () => {
  afterEach(() => {
    buckets.$testReset();
    documents.$testReset();
  });

  test('[bucket-t286] an eager root store is still shared: when it opens is no connection parameter', async () => {
    const server = { url: 'mongodb://127.0.0.1:1', database: 'x' };
    const root = DocumentMongodb.create('files')
      .configure({ ...server, eager: true })
      .attach();
    const opened = vi.spyOn(root, 'connect').mockResolvedValue();
    const own = vi.spyOn(DocumentMongodb.prototype, 'connect');
    const bucket = BucketGridfs.create('shared')
      .configure({ ...server, name: 'files' })
      .attach();
    // Shared: the root is opened (the stub leaves it closed, so its client is not there yet).
    await assert.rejects(bucket.connect(), testMatch.error({ code: 'leyyo.document.not-open' }));
    assert.equal(opened.mock.calls.length, 1);
    assert.equal(own.mock.calls.length, 0);
  });
});

describe.skipIf(url === undefined)('sharing (dsr.5.5)', () => {
  vitestKit.useRealRun({
    package: '@leyyo/bucket-gridfs',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
  afterEach(() => {
    buckets.$testReset();
    documents.$testReset();
  });

  test('[bucket-t170] an attached MongoDB store with the same parameters is shared', async () => {
    const root = DocumentMongodb.create('files')
      .configure({ url: url ?? '', database })
      .attach();
    const bucket = BucketGridfs.create('shared').configure(serverOf()).attach();
    // The bucket's host may start first: the shared store is opened by the bucket then.
    await bucket.connect();
    assert.equal(bucket.store, root);
    assert.equal(root.isConnected, true);
    await bucket.close();
    // The shared store stays its own host's.
    assert.equal(root.isConnected, true);
    await root.close();
  });

  test('[bucket-t171] other parameters or another .native(...) open a store of its own', async () => {
    const other = DocumentMongodb.create('other')
      .configure({ url: url ?? '', database: 'another_db' })
      .attach();
    const native = DocumentMongodb.create('native')
      .configure({ url: url ?? '', database })
      .native({ maxPoolSize: 3 })
      .attach();
    const bucket = BucketGridfs.create('own').configure(serverOf()).attach();
    await bucket.connect();
    const own = bucket.store;
    assert.notEqual(own, other);
    assert.notEqual(own, native);
    assert.ok(!documents.list().includes(own));
    await bucket.close();
    assert.equal(own.isConnected, false);
  });

  test('[bucket-t172] several matching stores stop the start', async () => {
    DocumentMongodb.create('one')
      .configure({ url: url ?? '', database })
      .attach();
    DocumentMongodb.create('two')
      .configure({ url: url ?? '', database })
      .attach();
    const bucket = BucketGridfs.create('ambiguous').configure(serverOf()).attach();
    const error = await testTool.rejectionOf(bucket.connect());
    assert.ok(error instanceof DeveloperError);
    testMatch.like(error, {
      code: 'leyyo.bucket.ambiguous-share',
      params: { connections: ['one', 'two'] },
    });
  });
});

describe.skipIf(url === undefined)('GridFS layout', () => {
  vitestKit.useRealRun({
    package: '@leyyo/bucket-gridfs',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
  const prefix = `leyyo-gridfs/${String(process.pid)}-${String(Date.now())}`;
  let bucket: BucketGridfs;

  beforeAll(async () => {
    bucket = BucketGridfs.create('layout')
      .configure(serverOf({ prefix, chunkSizeBytes: 4 }))
      .attach();
    await bucket.connect();
  });

  afterAll(async () => {
    const page = await bucket.list();
    await bucket.deleteMany(page.items.map((i) => i.key));
    await bucket.close();
    buckets.$testReset();
  });

  test('[bucket-t173] an object is a file named by its full key, its headers in the metadata', async () => {
    const written = await bucket.put('a/b.txt', '0123456789', {
      contentType: 'text/plain',
      metadata: { owner_id: 'u-1' },
    });
    const file = await bucket.native.files.findOne({ filename: `${prefix}/a/b.txt` });
    testMatch.like(file, {
      length: 10,
      chunkSize: 4,
      metadata: { contentType: 'text/plain', user: { owner_id: 'u-1' } },
    });
    assert.equal(written.etag, file?._id.toHexString());
    assert.equal(
      await bucket.native.chunks.countDocuments({ files_id: file?._id ?? new mongodb.ObjectId() }),
      3,
    );
  });

  test('[bucket-t174] a write replaces the object: one revision is left, its chunks too', async () => {
    const first = await bucket.put('replaced.txt', 'first');
    const second = await bucket.put('replaced.txt', 'second, longer');
    assert.notEqual(second.etag, first.etag);
    const files = await bucket.native.files.find({ filename: `${prefix}/replaced.txt` }).toArray();
    testMatch.same(
      files.map((f) => f._id.toHexString()),
      [second.etag],
    );
    assert.equal(
      await bucket.native.chunks.countDocuments({
        files_id: new mongodb.ObjectId(first.etag),
      }),
      0,
    );
  });

  test('[bucket-t175] reads the newest revision and lists the key once while two exist', async () => {
    await bucket.put('two.txt', 'old');
    const upload = bucket.native.gridfs.openUploadStream(`${prefix}/two.txt`, {
      metadata: { contentType: 'text/plain', user: {} },
    });
    await new Promise<void>((resolve, reject) => {
      Readable.from([Buffer.from('new')])
        .pipe(upload)
        .on('finish', resolve)
        .on('error', reject);
    });
    assert.equal(new TextDecoder().decode(await bucket.read('two.txt')), 'new');
    const page = await bucket.list({ prefix: 'two' });
    assert.equal(page.items.length, 1);
    testMatch.like(page.items[0], { etag: upload.id.toHexString(), size: 3 });
    await bucket.delete('two.txt');
    assert.equal(await bucket.native.files.countDocuments({ filename: `${prefix}/two.txt` }), 0);
  });

  test('[bucket-t357] a bucket without a prefix lists every object, page by page', async () => {
    const whole = BucketGridfs.create('whole')
      .configure(serverOf({ name: `whole_${String(process.pid)}_${String(Date.now())}` }))
      .attach();
    await whole.connect();
    try {
      await whole.put('a.txt', 'a');
      await whole.put('b/c.txt', 'c');
      const all = await whole.list({});
      testMatch.same(
        all.items.map((i) => i.key),
        ['a.txt', 'b/c.txt'],
      );
      testMatch.same((await whole.list({ delimiter: '/' })).prefixes, ['b/']);
      const first = await whole.list({ limit: 1 });
      const next = await whole.list({
        limit: 1,
        ...(first.cursor === undefined ? {} : { cursor: first.cursor }),
      });
      testMatch.same(
        [...first.items, ...next.items].map((i) => i.key),
        ['a.txt', 'b/c.txt'],
      );
    } finally {
      await whole.native.gridfs.drop();
      await whole.close();
    }
  });

  test('[bucket-t176] ranges across chunks, an end past the object, an empty object', async () => {
    const part = await bucket.get('a/b.txt', { range: { start: 3, end: 8 } });
    assert.equal(new TextDecoder().decode(await buffer(part.body)), '345678');
    const tail = await bucket.get('a/b.txt', { range: { start: 8, end: 50 } });
    assert.equal(new TextDecoder().decode(await buffer(tail.body)), '89');
    await bucket.put('empty.txt', new Uint8Array());
    testMatch.same(await bucket.read('empty.txt'), new Uint8Array());
    await assert.rejects(bucket.get('empty.txt', { range: { start: 0 } }), BucketRangeError);
  });

  test('[bucket-t177] a stream that fails leaves no chunks', async () => {
    const before = await bucket.native.chunks.countDocuments();
    const failing = new Readable({
      read() {
        this.push(Buffer.from('abcdefgh'));
        this.destroy(new Error('source failed'));
      },
    });
    await assert.rejects(bucket.put('failed.txt', failing));
    assert.equal(await bucket.exists('failed.txt'), false);
    assert.equal(await bucket.native.chunks.countDocuments(), before);
  });

  test('[bucket-t328] sweep removes the chunks of old killed uploads, never those of a file or of a young upload', async () => {
    const { chunks } = bucket.native;
    const hourAgo = Math.floor(Date.now() / 1000) - 3600;
    const killed = mongodb.ObjectId.createFromTime(hourAgo);
    const other = mongodb.ObjectId.createFromTime(hourAgo - 1);
    const young = new mongodb.ObjectId();
    const chunk = (id: mongodb.ObjectId, n: number): mongodb.GridFSChunk => ({
      _id: new mongodb.ObjectId(),
      files_id: id,
      n,
      data: Buffer.from('abcd'),
    });
    await chunks.insertMany([chunk(killed, 0), chunk(killed, 1), chunk(young, 0)]);
    await bucket.put('kept.txt', '0123456789');
    try {
      testMatch.like(await bucket.sweep({ maxAgeMs: 60_000 }), { chunks: 2, hasMore: false });
      assert.equal(await chunks.countDocuments({ files_id: killed }), 0);
      assert.equal(await chunks.countDocuments({ files_id: young }), 1);
      assert.equal(new TextDecoder().decode(await bucket.read('kept.txt')), '0123456789');
      // A limit leaves the rest to the next run.
      await chunks.insertMany([chunk(killed, 0), chunk(other, 0)]);
      testMatch.like(await bucket.sweep({ maxAgeMs: 60_000, limit: 1 }), {
        orphanFiles: 1,
        hasMore: true,
      });
      await bucket.sweep({ maxAgeMs: 60_000 });
      assert.equal(await chunks.countDocuments({ files_id: { $in: [killed, other] } }), 0);
    } finally {
      await chunks.deleteMany({ files_id: { $in: [killed, other, young] } });
      await bucket.delete('kept.txt');
    }
  });

  test('[bucket-t178] a transfer longer than requestTimeoutMs is not cut', async () => {
    const slow = BucketGridfs.create('slow')
      .configure(
        serverOf({ prefix: `${prefix}-slow`, chunkSizeBytes: 1024, requestTimeoutMs: 100 }),
      )
      .attach();
    await slow.connect();
    try {
      // 150 chunks: more than the first batch of the chunk cursor (101), so the download asks the
      // server again after the pause below.
      const content = new Uint8Array(150 * 1024).map((_v, index) => index % 251);
      const body = Readable.from(
        (async function* () {
          for (let index = 0; index < 3; index++) {
            await testTool.settle(60);
            yield Buffer.from(content.subarray(index * 51_200, (index + 1) * 51_200));
          }
        })(),
      );
      await slow.put('slow.bin', body);
      const object = await slow.get('slow.bin');
      const chunks: Buffer[] = [];
      for await (const chunk of object.body as AsyncIterable<Buffer>) {
        if (chunks.length === 0) {
          await testTool.settle(200);
        }
        chunks.push(chunk);
      }
      // node:assert compares the bytes at once; testMatch walks a typed array key by key, which
      // takes seconds for 150 KiB.
      assert.deepStrictEqual(new Uint8Array(Buffer.concat(chunks)), content);
      await slow.delete('slow.bin');
    } finally {
      await slow.close();
    }
  });

  /** A second bucket on the same files, with `maxListScan`. */
  async function scanningOf(name: string, maxListScan: number): Promise<BucketGridfs> {
    const scanning = BucketGridfs.create(name)
      .configure(serverOf({ prefix, chunkSizeBytes: 4, maxListScan }))
      .attach();
    await scanning.connect();
    return scanning;
  }

  test('[bucket-t179] a group is never read through: the next query starts past it', async () => {
    const keys = [1, 2, 3, 4, 5].map((n) => `tree/a/${String(n)}.txt`);
    for (const key of [...keys, 'tree/b/1.txt', 'tree/c.txt']) {
      await bucket.put(key, 'x');
    }
    // Three documents are read: one of each group and the key; the other four of `a/` are skipped.
    const scanning = await scanningOf('groups', 3);
    try {
      const page = await scanning.list({ prefix: 'tree/', delimiter: '/' });
      testMatch.same(page.prefixes, ['tree/a/', 'tree/b/']);
      testMatch.same(
        page.items.map((i) => i.key),
        ['tree/c.txt'],
      );
      assert.equal(page.cursor, undefined);
      const first = await scanning.list({ prefix: 'tree/', delimiter: '/', limit: 1 });
      testMatch.same(first.prefixes, ['tree/a/']);
      const second = await scanning.list({
        prefix: 'tree/',
        delimiter: '/',
        limit: 1,
        ...(first.cursor === undefined ? {} : { cursor: first.cursor }),
      });
      testMatch.same(second.prefixes, ['tree/b/']);
    } finally {
      await scanning.close();
      await bucket.deleteMany([...keys, 'tree/b/1.txt', 'tree/c.txt']);
    }
  });

  test('[bucket-t180] maxListScan ends a page early with a cursor; one key over it is BucketStorageError', async () => {
    const keys = [1, 2, 3, 4, 5].map((n) => `flat/${String(n)}.txt`);
    for (const key of keys) {
      await bucket.put(key, 'x');
    }
    const scanning = await scanningOf('scan', 2);
    try {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await scanning.list({
          prefix: 'flat/',
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...page.items.map((i) => i.key));
        cursor = page.cursor;
        pages += 1;
      } while (cursor !== undefined && pages < 10);
      testMatch.same(seen, keys);
      assert.ok(pages > 1);
      // Two revisions of one key, read with a limit of one document.
      await bucket.put('revisions.txt', 'old');
      const upload = bucket.native.gridfs.openUploadStream(`${prefix}/revisions.txt`, {
        metadata: { contentType: 'text/plain', user: {} },
      });
      await new Promise<void>((resolve, reject) => {
        Readable.from([Buffer.from('new')])
          .pipe(upload)
          .on('finish', resolve)
          .on('error', reject);
      });
      const tight = await scanningOf('tight', 1);
      try {
        const error = await testTool.rejectionOf(tight.list({ prefix: 'revisions' }));
        assert.ok(error instanceof BucketStorageError);
        testMatch.like(error.params, { op: 'list', maxListScan: 1 });
      } finally {
        await tight.close();
      }
    } finally {
      await scanning.close();
      await bucket.deleteMany([...keys, 'revisions.txt']);
    }
  });
});

describe('sealed fields', () => {
  test('[bucket-t181] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketGridfsConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, testMatch.someOf(['name', 'prefix', 'shouldCreate']));
    testMatch.same(
      sealed.filter((f) => ['chunkSizeBytes', 'requestTimeoutMs', 'maxListScan'].includes(f ?? '')),
      [],
    );
  });
});

describe('time limits (dsr.10.3)', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  /** The `timeoutMS` a bucket gives every call to MongoDB. */
  function callOptionsOf(name: string, options: Partial<BucketGridfsOptions>): object {
    const bucket = BucketGridfs.create(name)
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'x', name: 'files', ...options })
      .attach();
    return (bucket as unknown as { _timeoutOf(): object })._timeoutOf();
  }

  test("[bucket-t182] every call has a 5-minute limit without requestTimeoutMs; 0 is MongoDB's none", () => {
    testMatch.same(callOptionsOf('limit-default', {}), { timeoutMS: 300_000 });
    testMatch.same(callOptionsOf('limit-given', { requestTimeoutMs: 1500 }), { timeoutMS: 1500 });
    testMatch.same(callOptionsOf('limit-off', { requestTimeoutMs: 0 }), { timeoutMS: 0 });
  });
});

describe('resources', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t183] a copy whose upload fails closes the download of its source', async () => {
    const bucket = BucketGridfs.create('copy-release')
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'x', name: 'files' })
      .attach();
    const download = new Readable({ read: () => undefined });
    download.push(Buffer.from('abc'));
    const upload = new Writable({
      write: (_chunk, _encoding, callback) => {
        callback(new mongodb.MongoNetworkError('reset'));
      },
    });
    let aborted = 0;
    const native = {
      files: {
        findOne: (filter: { filename: string }) =>
          Promise.resolve(
            filter.filename === 'from'
              ? { _id: new mongodb.ObjectId(), filename: 'from', length: 3, metadata: {} }
              : null,
          ),
      },
      gridfs: {
        openDownloadStream: () => download,
        openUploadStream: () =>
          Object.assign(upload, {
            abort: () => {
              aborted++;
              return Promise.resolve();
            },
          }),
      },
    };
    const copy = (
      bucket as unknown as {
        copyObject(n: unknown, from: string, to: string, canOverwrite: boolean): Promise<string>;
      }
    ).copyObject(native, 'from', 'to', true);
    const error = await testTool.rejectionOf(copy);
    assert.ok(error instanceof mongodb.MongoNetworkError);
    assert.equal(aborted, 1);
    assert.ok(download.destroyed);
  });
});
