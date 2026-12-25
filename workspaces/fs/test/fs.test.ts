import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterAll, afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  backgroundWork,
  config,
  connections,
  DeveloperError,
  envSource,
  registry,
  Sealed,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { testKit } from '@leyyo/test';
import { vitestKit } from '@leyyo/test/vitest';
import {
  BucketAuthenticationError,
  BucketFullError,
  BucketHost,
  BucketInputError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
  type BucketSettings,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket-testing';
import {
  BUCKET_FS_CONFIG,
  BucketFs,
  BucketFsConfig,
  type BucketFsFiles,
  BucketFsLinkConfig,
  bucketFsLocalFiles,
  type BucketFsOptions,
  BucketFsSetup,
  BucketFsSweepConfig,
} from '@leyyo/bucket-fs';

const folder = testKit.tempFolder({});
const root = folder.path;
const secret = 'a-test-secret-of-at-least-32-characters';
let main: BucketFs | undefined;

afterAll(() => {
  buckets.$testReset();
  folder.remove();
});

/** The local file operations with another `stat`. */
function withStat(statOf: BucketFsFiles['stat']): BucketFsFiles {
  return Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, { stat: statOf });
}

/** A file system bucket over other file operations, as a driver over another file system is. */
class FilesFs extends BucketFs {
  private readonly _given: BucketFsFiles;

  constructor(
    name: string,
    settings: BucketSettings<BucketFsOptions, BucketFsOptions>,
    files: BucketFsFiles,
  ) {
    super('fs', name, settings);
    this._given = files;
  }

  static over(name: string, files: BucketFsFiles): BucketFsSetup {
    return new BucketFsSetup(name, (s, n) => new FilesFs(n, s, files), BucketFsConfig);
  }

  protected override openFiles(): Promise<BucketFsFiles> {
    return Promise.resolve(this._given);
  }
}

// A link is answered the way the application's route would: checked, then read or written.
bucketSuite(1, {
  attach: (name, prefix) => {
    const bucket = BucketFs.create(name)
      .configure({
        name: 'suite',
        root,
        prefix,
        shouldCreate: true,
        link: { baseUrl: 'https://files.example.com/suite', secret },
      })
      .attach();
    main ??= bucket;
    return bucket;
  },
  fetchLink: async (url, init) => {
    const bucket = main;
    if (bucket === undefined) {
      return { status: 500, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
    }
    // The body's size stands for the request's Content-Length.
    const checked = bucket.checkLink(
      url,
      init.method === 'GET' ? 'get' : 'put',
      init.body?.byteLength,
    );
    if (checked === undefined) {
      return { status: 403, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
    }
    if (init.method === 'PUT') {
      await bucket.put(checked.key, init.body ?? new Uint8Array(), {
        ...(checked.contentType === undefined ? {} : { contentType: checked.contentType }),
      });
      return { status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
    }
    const bytes = await bucket.read(checked.key);
    return { status: 200, arrayBuffer: () => Promise.resolve(bytes.slice().buffer) };
  },
});

describe('root', () => {
  test('[bucket-t105] a missing root fails the start and is never created', async () => {
    const missing = join(root, 'not-mounted');
    const bucket = BucketFs.create('missing')
      .configure({ name: 'files', root: missing, shouldCreate: true })
      .attach();
    assert.ok((await testTool.rejectionOf(bucket.connect())) instanceof BucketNotFoundError);
    assert.equal(await stat(missing).catch(() => undefined), undefined);
  });

  test('[bucket-t106] a root that is a file fails the start', async () => {
    const file = join(root, 'a-file');
    await writeFile(file, 'x');
    const bucket = BucketFs.create('file-root')
      .configure({ name: 'files', root: file, shouldCreate: true })
      .attach();
    assert.ok((await testTool.rejectionOf(bucket.connect())) instanceof BucketNotFoundError);
  });

  test('[bucket-t107] a root that is not writable fails the start', async () => {
    const locked = join(root, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o555);
    try {
      const bucket = BucketFs.create('locked')
        .configure({ name: 'files', root: locked, shouldCreate: true })
        .attach();
      assert.ok(
        (await testTool.rejectionOf(bucket.connect())) instanceof BucketAuthenticationError,
      );
    } finally {
      await chmod(locked, 0o755);
    }
  });

  test('[bucket-t108] without shouldCreate a missing bucket folder fails the start', async () => {
    const bucket = BucketFs.create('no-bucket').configure({ name: 'nothing', root }).attach();
    assert.ok((await testTool.rejectionOf(bucket.connect())) instanceof BucketNotFoundError);
    assert.equal(await stat(join(root, 'nothing')).catch(() => undefined), undefined);
  });

  test('[bucket-t109] requireMount refuses a root that is not a mount point', async () => {
    const bucket = BucketFs.create('unmounted')
      .configure({ name: 'files', root, requireMount: true, shouldCreate: true })
      .attach();
    assert.ok((await testTool.rejectionOf(bucket.connect())) instanceof BucketUnavailableError);
  });

  test('[bucket-t110] requireMount takes a root on another device than its parent', async () => {
    const mounted = withStat(async (path) => {
      const found = await bucketFsLocalFiles.stat(path);
      return found === undefined || path !== root ? found : { ...found, device: -1 };
    });
    const bucket = FilesFs.over('mounted', mounted)
      .configure({ name: 'mounted', root, requireMount: true, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.ping();
    assert.equal(bucket.isConnected, true);
    await bucket.close();
  });

  test('[bucket-t111] ping fails within requestTimeoutMs when the file system hangs', async () => {
    let isHung = false;
    const hanging = withStat((path) =>
      isHung ? new Promise(() => undefined) : bucketFsLocalFiles.stat(path),
    );
    const bucket = FilesFs.over('hanging', hanging)
      // Long enough for the real checks of connect on a loaded machine; ping then hangs for good.
      .configure({ name: 'hanging', root, shouldCreate: true, requestTimeoutMs: 1_000 })
      .attach();
    await bucket.connect();
    isHung = true;
    assert.ok((await testTool.rejectionOf(bucket.ping())) instanceof BucketTimeoutError);
    await bucket.close();
  });

  test('[bucket-t112] the checks leave only .leyyo-tmp and the bucket folders in the root', async () => {
    const own = vitestKit.tempFolder({}).path;
    const bucket = BucketFs.create('own')
      .configure({ name: 'files', root: own, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.ping();
    testMatch.same((await readdir(own)).sort(), ['.leyyo-meta', '.leyyo-tmp', 'files']);
    testMatch.same(await readdir(join(own, '.leyyo-tmp')), []);
    await bucket.close();
  });
});

describe('layout', () => {
  test('[bucket-t113] an object is at the hash path of its full key, its metadata at the key', async () => {
    const bucket = BucketFs.create('layout')
      .configure({ name: 'layout', root, prefix: 'tenants/acme', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('docs/a.txt', 'hello', { contentType: 'text/plain' });
    const hash = createHash('sha1').update('tenants/acme/docs/a.txt').digest('hex');
    const metaPath = join(root, '.leyyo-meta', 'layout', 'tenants', 'acme', 'docs', 'a.txt.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    testMatch.like(meta, { key: 'tenants/acme/docs/a.txt', hash, size: 5 });
    // One data file per write: the hash of the key and a UUID.
    assert.match(String(meta['file']), new RegExp(`^${hash}-[0-9a-f-]{36}$`));
    const path = join(root, 'layout', hash.slice(0, 3), hash.slice(3, 6), String(meta['file']));
    assert.equal(await readFile(path, 'utf8'), 'hello');
    await bucket.delete('docs/a.txt');
    assert.equal(await stat(path).catch(() => undefined), undefined);
    assert.equal(await stat(metaPath).catch(() => undefined), undefined);
    await bucket.close();
  });

  test('[bucket-t114] a key can be an object and a folder at once, also beside a .json segment', async () => {
    const bucket = BucketFs.create('both')
      .configure({ name: 'both', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('a', '1');
    await bucket.put('a/b', '2');
    await bucket.put('a.json/b', '3');
    await bucket.put('a.json~/c', '4');
    assert.equal(new TextDecoder().decode(await bucket.read('a')), '1');
    assert.equal(new TextDecoder().decode(await bucket.read('a.json/b')), '3');
    assert.equal(new TextDecoder().decode(await bucket.read('a.json~/c')), '4');
    const page = await bucket.list();
    testMatch.same(
      page.items.map((i) => i.key),
      ['a', 'a.json/b', 'a.json~/c', 'a/b'],
    );
    await bucket.deleteMany(['a', 'a/b', 'a.json/b', 'a.json~/c']);
    testMatch.same((await bucket.list()).items, []);
    await bucket.close();
  });

  test('[bucket-t115] a file put into the bucket folder by other means is not an object', async () => {
    const bucket = BucketFs.create('foreign')
      .configure({ name: 'foreign', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await writeFile(join(root, 'foreign', 'dropped.txt'), 'x');
    assert.equal(await bucket.exists('dropped.txt'), false);
    testMatch.same((await bucket.list()).items, []);
    await bucket.close();
  });

  test('[bucket-t116] a list prefix never walks out of the bucket with ..', async () => {
    const bucket = BucketFs.create('walk')
      .configure({ name: 'walk', root, prefix: 'tenants/acme', shouldCreate: true })
      .attach();
    const other = BucketFs.create('walk-other')
      .configure({ name: 'walk', root, prefix: 'tenants/globex', shouldCreate: true })
      .attach();
    await bucket.connect();
    await other.connect();
    await other.put('secret.txt', 'x');
    for (const prefix of ['../globex/', '../../tenants/globex/', '../']) {
      assert.ok(
        (await testTool.rejectionOf(bucket.list({ prefix }))) instanceof BucketInputError,
        prefix,
      );
    }
    testMatch.same((await bucket.list()).items, []);
    await other.delete('secret.txt');
    await bucket.close();
    await other.close();
  });
});

describe('config', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[bucket-t117] the main bucket reads BUCKET_FS_*, another name its own keys', () => {
    vi.stubEnv('BUCKET_FS_NAME', 'files');
    vi.stubEnv('BUCKET_FS_ROOT', '/var/data');
    vi.stubEnv('BUCKET_FS_REQUIRE_MOUNT', 'true');
    vi.stubEnv('BUCKET_FS_LINK_BASE_URL', 'https://files.example.com/files');
    vi.stubEnv('BUCKET_FS_LINK_SECRET', secret);
    vi.stubEnv('BUCKET_FS_REPORTS_NAME', 'reports');
    vi.stubEnv('BUCKET_FS_REPORTS_ROOT', '/mnt/reports');
    vi.stubEnv('BUCKET_FS_REPORTS_PREFIX', 'tenants/acme');
    const files = BucketFs.create().configure(BUCKET_FS_CONFIG).attach();
    const reports = BucketFs.create('reports').configure(BucketFsConfig).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(files.$leyyo.options(), {
      name: 'files',
      root: '/var/data',
      requireMount: true,
      link: { baseUrl: 'https://files.example.com/files', secret },
    });
    assert.equal(files.hasLinks, true);
    testMatch.like(reports.$leyyo.options(), { name: 'reports', root: '/mnt/reports' });
    assert.equal(reports.$leyyo.options().requireMount, undefined);
    assert.equal(reports.hasLinks, false);
    assert.equal(reports.prefix, 'tenants/acme');
  });
});

describe('links', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  /** A file system bucket with links. */
  function linked(name: string, prefix: string, baseUrl: string): BucketFs {
    return BucketFs.create(name)
      .configure({ name: 'links', root, prefix, shouldCreate: true, link: { baseUrl, secret } })
      .attach();
  }

  test('[bucket-t118] a link of one connection does not open another that shares the secret', async () => {
    const acme = linked('acme', 'tenants/acme', 'https://files.example.com/files');
    const globex = linked('globex', 'tenants/globex', 'https://files.example.com/files');
    await acme.connect();
    await globex.connect();
    const url = await acme.signUrl('report.pdf');
    assert.equal(acme.checkLink(url, 'get')?.key, 'report.pdf');
    assert.equal(globex.checkLink(url, 'get'), undefined);
    const put = await acme.signUrl('report.pdf', { method: 'put', contentType: 'text/plain' });
    assert.equal(globex.checkLink(put, 'put'), undefined);
  });

  test('[bucket-t119] a link of one route does not open another route', async () => {
    const one = linked('route-one', 'shared', 'https://files.example.com/one');
    const two = linked('route-two', 'shared', 'https://files.example.com/two');
    await one.connect();
    await two.connect();
    const url = (await one.signUrl('a.txt')).replace('/one/', '/two/');
    assert.equal(two.checkLink(url, 'get'), undefined);
  });

  test('[bucket-t120] a URL that does not parse is refused, not thrown', async () => {
    const bucket = linked('broken-url', 'broken', 'https://files.example.com/files');
    await bucket.connect();
    assert.equal(bucket.checkLink('http://[', 'get'), undefined);
    assert.equal(bucket.checkLink('//[::1', 'get'), undefined);
  });

  test('[bucket-t121] a relative link.baseUrl stops the start', async () => {
    const bucket = linked('relative', 'relative', '/files');
    const error = await testTool.rejectionOf(bucket.connect());
    assert.ok(error instanceof DeveloperError);
    testMatch.like(error.params, { option: 'link.baseUrl' });
  });

  test('[bucket-t122] a get link answers as an attachment with nosniff; a put link binds a type', async () => {
    const bucket = linked('headers', 'headers', 'https://files.example.com/files');
    await bucket.connect();
    testMatch.same(bucket.checkLink(await bucket.signUrl('a.html'), 'get')?.headers, {
      'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff',
    });
    const inline = await bucket.signUrl('a.png', { contentDisposition: 'inline' });
    assert.equal(bucket.checkLink(inline, 'get')?.headers['Content-Disposition'], 'inline');
    const put = await bucket.signUrl('a.html', { method: 'put' });
    assert.equal(bucket.checkLink(put, 'put')?.contentType, 'application/octet-stream');
    const html = new URL(put);
    html.searchParams.set('type', 'text/html');
    assert.equal(bucket.checkLink(html, 'put'), undefined);
    html.searchParams.delete('type');
    assert.equal(bucket.checkLink(html, 'put'), undefined);
  });

  test('[bucket-t274] a put link that binds a size needs a Content-Length of that size', async () => {
    const bucket = linked('sized', 'sized', 'https://files.example.com/files');
    await bucket.connect();
    const url = await bucket.signUrl('a.bin', { method: 'put', contentLengthBytes: 5 });
    testMatch.like(bucket.checkLink(url, 'put', 5), { key: 'a.bin', contentLengthBytes: 5 });
    assert.equal(bucket.checkLink(url, 'put', 6), undefined);
    assert.equal(bucket.checkLink(url, 'put', 4), undefined);
    assert.equal(bucket.checkLink(url, 'put'), undefined);
    const changed = new URL(url);
    changed.searchParams.set('length', '6');
    assert.equal(bucket.checkLink(changed, 'put', 6), undefined);
    changed.searchParams.delete('length');
    assert.equal(bucket.checkLink(changed, 'put', 6), undefined);
    const free = await bucket.signUrl('a.bin', { method: 'put' });
    assert.equal(bucket.checkLink(free, 'put', 6)?.contentLengthBytes, undefined);
  });
});

describe('request time', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t123] every request fails within requestTimeoutMs when the file system hangs', async () => {
    let isHung = false;
    let releases: (() => void)[] = [];
    // A request that is answered only between the calls (bucket-t376: two at once stop the rest).
    const hang = (): Promise<undefined> =>
      new Promise((resolve) => {
        releases.push(() => {
          resolve(undefined);
        });
      });
    const hanging = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      readFile: (path: string) => (isHung ? hang() : bucketFsLocalFiles.readFile(path)),
      readdir: (path: string) => (isHung ? hang() : bucketFsLocalFiles.readdir(path)),
      unlink: (path: string) => (isHung ? hang() : bucketFsLocalFiles.unlink(path)),
      createWriteStream: (path: string) =>
        isHung
          ? new Writable({ construct: (done) => releases.push(done) })
          : bucketFsLocalFiles.createWriteStream(path),
    });
    const bucket = FilesFs.over('hung-requests', hanging)
      // Long enough for the real connect and put on a loaded machine, short enough for the calls below.
      .configure({ name: 'hung', root, shouldCreate: true, requestTimeoutMs: 300 })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', 'x');
    isHung = true;
    for (const call of [
      () => bucket.put('b.txt', 'x'),
      () => bucket.read('a.txt'),
      () => bucket.stat('a.txt'),
      () => bucket.list(),
      () => bucket.copy('a.txt', 'c.txt'),
      () => bucket.delete('a.txt'),
    ]) {
      assert.ok((await testTool.rejectionOf(call())) instanceof BucketTimeoutError);
      for (const release of releases) {
        release();
      }
      releases = [];
      await testTool.settle(5);
    }
    isHung = false;
    await bucket.delete('a.txt');
    await bucket.close();
  });

  test('[bucket-t326] an aborted put or part rejects with the reason and closes the file the storage holds', async () => {
    const outputs: Writable[] = [];
    let isHung = false;
    const hanging = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      // The file opens, then takes no byte: a write that never comes back.
      createWriteStream: (path: string) => {
        if (!isHung) {
          return bucketFsLocalFiles.createWriteStream(path);
        }
        const output = new Writable({ write: () => undefined });
        queueMicrotask(() => output.emit('ready'));
        outputs.push(output);
        return output;
      },
    });
    const bucket = FilesFs.over('aborted-writes', hanging)
      .configure({ name: 'aborted', root, shouldCreate: true, requestTimeoutMs: 60_000 })
      .attach();
    await bucket.connect();
    const upload = await bucket.startMultipart('parts.bin');
    isHung = true;
    for (const call of [
      (signal: AbortSignal) => bucket.put('a.txt', 'x', { signal }),
      (signal: AbortSignal) => bucket.putPart(upload, 1, new Uint8Array([1]), { signal }),
    ]) {
      const controller = new AbortController();
      const running = testTool.rejectionOf(call(controller.signal));
      await testTool.until(() => outputs.length > 0, { timeoutMs: 1000, intervalMs: 1 });
      const reason = new BucketTimeoutError({ connection: 'aborted' });
      controller.abort(reason);
      assert.equal(await running, reason);
      // The signal reached the stream: the file is closed, not left waiting for 60 seconds.
      const output = outputs.pop();
      await testTool.until(() => output?.destroyed === true, { timeoutMs: 1000, intervalMs: 1 });
    }
    isHung = false;
    await bucket.abortMultipart(upload);
    await bucket.close();
  });

  test('[bucket-t124] a transfer longer than requestTimeoutMs is not cut', async () => {
    const bucket = BucketFs.create('slow')
      .configure({ name: 'slow', root, shouldCreate: true, requestTimeoutMs: 50 })
      .attach();
    await bucket.connect();
    const slow = Readable.from(
      (async function* () {
        for (let index = 0; index < 4; index++) {
          await testTool.settle(40);
          yield Buffer.from('x');
        }
      })(),
    );
    await bucket.put('slow.txt', slow);
    assert.equal(new TextDecoder().decode(await bucket.read('slow.txt')), 'xxxx');
    await bucket.delete('slow.txt');
    await bucket.close();
  });

  test('[bucket-t321] a request the file system answered while the event loop was held is no timeout', async () => {
    let isHolding = false;
    let reads = 0;
    const holding = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      // A real read; another call's synchronous work then holds the loop past the timeout,
      // while the read is done long before the loop is free.
      readFile: (path: string) => {
        const found = bucketFsLocalFiles.readFile(path);
        if (isHolding) {
          reads++;
          queueMicrotask(() => {
            const until = performance.now() + 200;
            while (performance.now() < until) {
              // Busy.
            }
          });
        }
        return found;
      },
    });
    const bucket = FilesFs.over('held-loop', holding)
      .configure({ name: 'held', root, shouldCreate: true, requestTimeoutMs: 50 })
      .attach();
    await bucket.connect();
    await bucket.put('held.txt', Buffer.from('held'));
    isHolding = true;
    for (let round = 0; round < 10; round++) {
      assert.equal(await bucket.exists('held.txt'), true);
    }
    isHolding = false;
    assert.ok(reads >= 10);
    await bucket.delete('held.txt');
    await bucket.close();
  });

  test('[bucket-t125] a transfer the file system stalls after the open fails with BucketTimeoutError', async () => {
    let isStalled = false;
    const stalling = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      // Opens, gives a byte, then nothing more.
      createReadStream: (path: string, range?: { start: number; end?: number }) => {
        if (!isStalled) {
          return bucketFsLocalFiles.createReadStream(path, range);
        }
        const stream = new Readable({ read: () => undefined });
        setImmediate(() => {
          stream.emit('ready');
          stream.push(Buffer.from('x'));
        });
        return stream;
      },
      // Opens, then takes no byte.
      createWriteStream: (path: string) => {
        if (!isStalled) {
          return bucketFsLocalFiles.createWriteStream(path);
        }
        const stream = new Writable({ highWaterMark: 1, write: () => undefined });
        setImmediate(() => stream.emit('ready'));
        return stream;
      },
    });
    const bucket = FilesFs.over('stalled-transfers', stalling)
      .configure({ name: 'stalled', root, shouldCreate: true, requestTimeoutMs: 100 })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', 'abc');
    isStalled = true;
    assert.ok((await testTool.rejectionOf(bucket.read('a.txt'))) instanceof BucketTimeoutError);
    const body = Readable.from(Array.from({ length: 8 }, () => Buffer.alloc(65_536)));
    assert.ok(
      (await testTool.rejectionOf(bucket.put('b.bin', body))) instanceof BucketTimeoutError,
    );
    isStalled = false;
    assert.equal(await bucket.exists('b.bin'), false);
    await bucket.delete('a.txt');
    await bucket.close();
  });
});

describe('sealed fields of BucketFsConfig', () => {
  test('[bucket-t126] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketFsConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['name', 'prefix', 'requireMount', 'root', 'shouldCreate']);
  });
});

describe('sealed fields of BucketFsLinkConfig', () => {
  test('[bucket-t127] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketFsLinkConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['baseUrl', 'secret']);
  });
});

/** The data files of a key of a bucket under `root`: the versions in its hash folder. */
async function dataFilesOf(bucketName: string, key: string): Promise<string[]> {
  const hash = createHash('sha1').update(key).digest('hex');
  const folder = join(root, bucketName, hash.slice(0, 3), hash.slice(3, 6));
  const names = await readdir(folder).catch(() => [] as string[]);
  return names.filter((n) => n.startsWith(hash)).sort();
}

/** The path of a data file of a key. */
function dataPathOf(bucketName: string, key: string, file: string): string {
  const hash = createHash('sha1').update(key).digest('hex');
  return join(root, bucketName, hash.slice(0, 3), hash.slice(3, 6), file);
}

/** The intents of a bucket under `root`. */
async function intentsOf(bucketName: string): Promise<string[]> {
  return readdir(join(root, '.leyyo-intents', bucketName)).catch(() => [] as string[]);
}

/** Waits until `isDone` holds, at most a second. */

/** Sets the time of a file two days back, older than the default sweep age. */
async function age(path: string): Promise<void> {
  const old = new Date(Date.now() - 2 * 86_400_000);
  await utimes(path, old, old);
}

describe('sweep', () => {
  afterEach(() => {
    backgroundWork.$testReset();
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[bucket-t128] connect deletes temporary files older than maxAgeMs and keeps newer ones', async () => {
    const own = vitestKit.tempFolder({}).path;
    await mkdir(join(own, '.leyyo-tmp'));
    const stale = join(own, '.leyyo-tmp', 'stale-upload');
    const fresh = join(own, '.leyyo-tmp', 'fresh-upload');
    await writeFile(stale, 'half');
    await writeFile(fresh, 'half');
    await age(stale);
    const bucket = BucketFs.create('sweep-connect')
      .configure({ name: 'files', root: own, shouldCreate: true })
      .attach();
    await bucket.connect();
    // The sweep of connect runs in the background; the start does not wait for it.
    await testTool.until(async () => (await readdir(join(own, '.leyyo-tmp'))).length === 1, {
      timeoutMs: 1000,
      intervalMs: 20,
    });
    testMatch.same(await readdir(join(own, '.leyyo-tmp')), ['fresh-upload']);
    await bucket.close();
  });

  test('[bucket-t129] a sweep looks at most at limit entries and says when more are left', async () => {
    const own = vitestKit.tempFolder({}).path;
    await mkdir(join(own, '.leyyo-tmp'));
    for (const name of ['a', 'b', 'c']) {
      await writeFile(join(own, '.leyyo-tmp', name), 'x');
      await age(join(own, '.leyyo-tmp', name));
    }
    const bucket = BucketFs.create('sweep-limit')
      .configure({ name: 'files', root: own, shouldCreate: true, sweep: { limit: 2 } })
      .attach();
    await bucket.connect();
    await testTool.until(async () => (await readdir(join(own, '.leyyo-tmp'))).length < 3, {
      timeoutMs: 1000,
      intervalMs: 20,
    });
    await testTool.settle(20);
    assert.equal((await readdir(join(own, '.leyyo-tmp'))).length, 1);
    testMatch.same(await bucket.sweep(), {
      temporaryFiles: 1,
      intents: 0,
      dataFiles: 0,
      migratedObjects: 0,
      hasMore: false,
    });
    await bucket.close();
  });

  test('[bucket-t130] the sweep runs again every intervalMs', async () => {
    const own = vitestKit.tempFolder({}).path;
    const bucket = BucketFs.create('sweep-interval')
      .configure({ name: 'files', root: own, shouldCreate: true, sweep: { intervalMs: 20 } })
      .attach();
    await bucket.connect();
    const stale = join(own, '.leyyo-tmp', 'stale-upload');
    await writeFile(stale, 'half');
    await age(stale);
    await testTool.until(async () => (await readdir(join(own, '.leyyo-tmp'))).length === 0, {
      timeoutMs: 1000,
      intervalMs: 20,
    });
    testMatch.same(await readdir(join(own, '.leyyo-tmp')), []);
    await bucket.close();
  });

  test('[bucket-t131] a wrong sweep option stops the start', async () => {
    for (const sweep of [
      { maxAgeMs: 0 },
      { intervalMs: -1 },
      { intervalMs: 2_147_483_648 },
      { limit: 0 },
      { limit: 1.5 },
    ]) {
      const bucket = BucketFs.create('sweep-wrong')
        .configure({ name: 'files', root, shouldCreate: true, sweep })
        .attach();
      assert.ok(
        (await testTool.rejectionOf(bucket.connect())) instanceof DeveloperError,
        JSON.stringify(sweep),
      );
      buckets.$testReset();
    }
  });

  test('[bucket-t132] the sweep reads BUCKET_FS_SWEEP_*; its fields are tuning, not sealed', () => {
    vi.stubEnv('BUCKET_FS_NAME', 'files');
    vi.stubEnv('BUCKET_FS_ROOT', '/var/data');
    vi.stubEnv('BUCKET_FS_SWEEP_MAX_AGE_MS', '3600000');
    vi.stubEnv('BUCKET_FS_SWEEP_INTERVAL_MS', '0');
    vi.stubEnv('BUCKET_FS_SWEEP_LIMIT', '50');
    const files = BucketFs.create().configure(BUCKET_FS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(files.$leyyo.options(), {
      sweep: { maxAgeMs: 3_600_000, intervalMs: 0, limit: 50 },
    });
    const sealed = registry.decoratorsOf(BucketFsSweepConfig, { def: registry.get(Sealed) });
    testMatch.same(sealed, []);
  });

  test('[bucket-t133] close waits for a sweep held by a file system that does not answer at most requestTimeoutMs', async () => {
    const own = vitestKit.tempFolder({}).path;
    const hash = createHash('sha1').update('a.txt').digest('hex');
    await mkdir(join(own, 'files', hash.slice(0, 3), hash.slice(3, 6)), { recursive: true });
    await writeFile(join(own, 'files', hash.slice(0, 3), hash.slice(3, 6), hash), 'old');
    await mkdir(join(own, '.leyyo-meta', 'files'), { recursive: true });
    await writeFile(
      join(own, '.leyyo-meta', 'files', 'a.txt.json'),
      JSON.stringify({
        key: 'a.txt',
        hash,
        size: 3,
        lastModified: new Date().toISOString(),
        etag: 'e',
        contentType: 'text/plain',
        metadata: {},
      }),
    );
    let copies = 0;
    // The copy of the move of the old layout never ends (a hung mount); it is not limited.
    const hanging = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      copyFile: () => {
        copies++;
        return new Promise<void>(() => undefined);
      },
    });
    const bucket = FilesFs.over('sweep-hung', hanging)
      .configure({
        name: 'files',
        root: own,
        shouldCreate: true,
        requestTimeoutMs: 100,
        sweep: { intervalMs: 0 },
      })
      .attach();
    await bucket.connect();
    for (let index = 0; index < 50 && copies === 0; index++) {
      await testTool.settle(10);
    }
    assert.equal(copies, 1);
    const startedAt = Date.now();
    await bucket.close();
    assert.ok(Date.now() - startedAt < 1000);
    assert.equal(bucket.isConnected, false);
  });

  test('[bucket-t298] a running sweep is deferred work of backgroundWork, so the stop waits for it', async () => {
    const own = vitestKit.tempFolder({}).path;
    const hash = createHash('sha1').update('a.txt').digest('hex');
    await mkdir(join(own, 'files', hash.slice(0, 3), hash.slice(3, 6)), { recursive: true });
    await writeFile(join(own, 'files', hash.slice(0, 3), hash.slice(3, 6), hash), 'old');
    await mkdir(join(own, '.leyyo-meta', 'files'), { recursive: true });
    await writeFile(
      join(own, '.leyyo-meta', 'files', 'a.txt.json'),
      JSON.stringify({
        key: 'a.txt',
        hash,
        size: 3,
        lastModified: new Date().toISOString(),
        etag: 'e',
        contentType: 'text/plain',
        metadata: {},
      }),
    );
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let copies = 0;
    // The copy of the move of the old layout waits until the test releases it.
    const holding = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      copyFile: async (from: string, to: string) => {
        copies++;
        await held;
        await bucketFsLocalFiles.copyFile(from, to);
      },
    });
    const bucket = FilesFs.over('sweep-pending', holding)
      .configure({ name: 'files', root: own, shouldCreate: true, sweep: { intervalMs: 0 } })
      .attach();
    await bucket.connect();
    await testTool.until(() => copies === 1, { timeoutMs: 1000 });
    assert.equal(backgroundWork.pending, 1);
    release();
    await backgroundWork.settle();
    assert.equal(backgroundWork.pending, 0);
    await bucket.close();
  });
});

describe('metadata and data', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  /** The local file operations, failing or hanging the rename of metadata on demand. */
  function metaFailing(state: { mode: 'ok' | 'fail' | 'hang' }): BucketFsFiles {
    return Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      rename: (from: string, to: string, canOverwrite: boolean) => {
        if (to.includes('.leyyo-meta') && state.mode === 'fail') {
          return Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }));
        }
        if (to.includes('.leyyo-meta') && state.mode === 'hang') {
          return new Promise(() => undefined);
        }
        return bucketFsLocalFiles.rename(from, to, canOverwrite);
      },
    });
  }

  test('[bucket-t134] a failed metadata write leaves the old object whole and no new data file', async () => {
    const state: { mode: 'ok' | 'fail' | 'hang' } = { mode: 'ok' };
    const bucket = FilesFs.over('meta-fail', metaFailing(state))
      .configure({ name: 'meta-fail', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    const first = await bucket.put('a.txt', 'old');
    state.mode = 'fail';
    assert.notEqual(
      await testTool.rejectionOf(bucket.put('a.txt', 'a longer new body')),
      undefined,
    );
    state.mode = 'ok';
    const info = await bucket.stat('a.txt');
    testMatch.like(info, { size: 3, etag: first.etag });
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'old');
    assert.equal((await dataFilesOf('meta-fail', 'a.txt')).length, 1);
    testMatch.same(await intentsOf('meta-fail'), []);
    await bucket.close();
  });

  test('[bucket-t135] a timed-out metadata write leaves its intent; the sweep removes the new data file', async () => {
    const state: { mode: 'ok' | 'fail' | 'hang' } = { mode: 'ok' };
    const bucket = FilesFs.over('meta-hang', metaFailing(state))
      .configure({ name: 'meta-hang', root, shouldCreate: true, requestTimeoutMs: 50 })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', 'old');
    state.mode = 'hang';
    assert.ok(
      (await testTool.rejectionOf(bucket.put('a.txt', 'new'))) instanceof BucketTimeoutError,
    );
    state.mode = 'ok';
    assert.equal((await dataFilesOf('meta-hang', 'a.txt')).length, 2);
    const intents = await intentsOf('meta-hang');
    assert.equal(intents.length, 1);
    // A young intent is left alone: its operation may still be under way.
    assert.equal((await bucket.sweep()).intents, 0);
    await age(join(root, '.leyyo-intents', 'meta-hang', intents[0] ?? ''));
    testMatch.like(await bucket.sweep(), { intents: 1, dataFiles: 1 });
    assert.equal((await dataFilesOf('meta-hang', 'a.txt')).length, 1);
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'old');
    testMatch.same(await intentsOf('meta-hang'), []);
    await bucket.close();
  });

  test('[bucket-t136] a delete whose data file fails to go hides the object and the sweep removes the file later', async () => {
    let isFailing = false;
    const files = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      unlink: (path: string) =>
        isFailing && path.includes(join(root, 'data-fail'))
          ? Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }))
          : bucketFsLocalFiles.unlink(path),
    });
    const bucket = FilesFs.over('data-fail', files)
      .configure({ name: 'data-fail', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', 'x');
    isFailing = true;
    await bucket.delete('a.txt');
    isFailing = false;
    assert.equal(await bucket.exists('a.txt'), false);
    assert.equal((await dataFilesOf('data-fail', 'a.txt')).length, 1);
    const intents = await intentsOf('data-fail');
    assert.equal(intents.length, 1);
    await age(join(root, '.leyyo-intents', 'data-fail', intents[0] ?? ''));
    testMatch.like(await bucket.sweep(), { intents: 1, dataFiles: 1 });
    testMatch.same(await dataFilesOf('data-fail', 'a.txt'), []);
    await bucket.close();
  });

  /** The local file operations on a disk that takes no new bytes while `state.isFull`. */
  function filling(state: { isFull: boolean; canUnlinkData?: boolean }): BucketFsFiles {
    return Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      writeFile: async (path: string, text: string) => {
        if (state.isFull) {
          // As node does: the file is made, its bytes are not taken.
          await bucketFsLocalFiles.writeFile(path, '');
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        await bucketFsLocalFiles.writeFile(path, text);
      },
      unlink: (path: string) =>
        state.canUnlinkData === false && /[0-9a-f]{40}-[0-9a-f-]{36}$/.test(path)
          ? Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }))
          : bucketFsLocalFiles.unlink(path),
    });
  }

  test('[bucket-t355] an object is deleted on a full disk, its data too', async () => {
    const state = { isFull: false };
    const bucket = FilesFs.over('full', filling(state))
      .configure({ name: 'full', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('a/b.txt', 'old');
    await bucket.put('c.txt', 'kept');
    state.isFull = true;
    await assert.rejects(bucket.put('d.txt', 'new'), BucketFullError);
    await bucket.delete('a/b.txt');
    assert.equal(await bucket.exists('a/b.txt'), false);
    testMatch.same(await dataFilesOf('full', 'a/b.txt'), []);
    testMatch.same(await intentsOf('full'), []);
    assert.equal(new TextDecoder().decode(await bucket.read('c.txt')), 'kept');
    // A key that is not there stops nothing, as on a disk with room.
    await bucket.deleteMany(['missing.txt', 'c.txt']);
    assert.equal(await bucket.exists('c.txt'), false);
    await bucket.close();
  });

  test('[bucket-t356] a delete on a full disk that stops halfway is finished by the sweep', async () => {
    const state = { isFull: false, canUnlinkData: true };
    const bucket = FilesFs.over('full-cut', filling(state))
      .configure({ name: 'full-cut', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', 'old');
    state.isFull = true;
    state.canUnlinkData = false;
    await bucket.delete('a.txt');
    assert.equal(await bucket.exists('a.txt'), false);
    assert.equal((await dataFilesOf('full-cut', 'a.txt')).length, 1);
    const intents = await intentsOf('full-cut');
    assert.equal(intents.length, 1);
    await age(join(root, '.leyyo-intents', 'full-cut', intents[0] ?? ''));
    state.canUnlinkData = true;
    testMatch.like(await bucket.sweep(), { intents: 1, dataFiles: 1 });
    testMatch.same(await dataFilesOf('full-cut', 'a.txt'), []);
    testMatch.same(await intentsOf('full-cut'), []);
    await bucket.close();
  });

  test('[bucket-t137] an overwrite, a copy and a delete leave one data file per object and no intent', async () => {
    const bucket = BucketFs.create('versions')
      .configure({ name: 'versions', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', '1');
    await bucket.put('a.txt', '22');
    await bucket.copy('a.txt', 'b.txt');
    await bucket.copy('a.txt', 'b.txt');
    assert.equal((await dataFilesOf('versions', 'a.txt')).length, 1);
    assert.equal((await dataFilesOf('versions', 'b.txt')).length, 1);
    assert.equal(new TextDecoder().decode(await bucket.read('b.txt')), '22');
    await bucket.deleteMany(['a.txt', 'b.txt']);
    testMatch.same(await dataFilesOf('versions', 'a.txt'), []);
    testMatch.same(await dataFilesOf('versions', 'b.txt'), []);
    testMatch.same(await intentsOf('versions'), []);
    await bucket.close();
  });

  test('[bucket-t138] a version no intent names (a writer that lost a race) goes once old; a young one is kept for the sweep', async () => {
    const bucket = BucketFs.create('strangers')
      .configure({ name: 'strangers', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', '1');
    const hash = createHash('sha1').update('a.txt').digest('hex');
    const old = `${hash}-00000000-0000-4000-8000-000000000001`;
    const young = `${hash}-00000000-0000-4000-8000-000000000002`;
    await writeFile(dataPathOf('strangers', 'a.txt', old), 'lost');
    await age(dataPathOf('strangers', 'a.txt', old));
    await writeFile(dataPathOf('strangers', 'a.txt', young), 'under way');
    await bucket.put('a.txt', '2');
    const left = await dataFilesOf('strangers', 'a.txt');
    assert.equal(left.length, 2);
    assert.ok(left.includes(young));
    assert.ok(!left.includes(old));
    const intents = await intentsOf('strangers');
    assert.equal(intents.length, 1);
    await age(dataPathOf('strangers', 'a.txt', young));
    await age(join(root, '.leyyo-intents', 'strangers', intents[0] ?? ''));
    testMatch.like(await bucket.sweep(), { intents: 1, dataFiles: 1 });
    assert.equal((await dataFilesOf('strangers', 'a.txt')).length, 1);
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), '2');
    await bucket.close();
  });

  test('[bucket-t139] an object of the old layout (data at the hash) is read, replaced and deleted', async () => {
    const bucket = BucketFs.create('legacy')
      .configure({ name: 'legacy', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    const hash = createHash('sha1').update('a.txt').digest('hex');
    await mkdir(join(root, 'legacy', hash.slice(0, 3), hash.slice(3, 6)), { recursive: true });
    await writeFile(dataPathOf('legacy', 'a.txt', hash), 'old');
    await writeFile(
      join(root, '.leyyo-meta', 'legacy', 'a.txt.json'),
      JSON.stringify({
        key: 'a.txt',
        hash,
        size: 3,
        lastModified: new Date().toISOString(),
        etag: 'e',
        contentType: 'text/plain',
        metadata: {},
      }),
    );
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'old');
    await bucket.put('a.txt', 'new');
    assert.ok(!(await dataFilesOf('legacy', 'a.txt')).includes(hash));
    await bucket.delete('a.txt');
    testMatch.same(await dataFilesOf('legacy', 'a.txt'), []);
    await bucket.close();
  });

  test('[bucket-t140] the sweep moves objects of the old layout to their own data file and deletes old data files no metadata points to', async () => {
    const own = vitestKit.tempFolder({}).path;
    const hashOf = (key: string): string => createHash('sha1').update(key).digest('hex');
    const pathOf = (hash: string): string =>
      join(own, 'files', hash.slice(0, 3), hash.slice(3, 6), hash);
    // An object of the old layout, and the data of a key whose metadata never came (old, so it goes).
    const live = hashOf('a.txt');
    const orphan = hashOf('gone.txt');
    for (const hash of [live, orphan]) {
      await mkdir(join(own, 'files', hash.slice(0, 3), hash.slice(3, 6)), { recursive: true });
    }
    await writeFile(pathOf(live), 'old');
    await writeFile(pathOf(orphan), 'lost');
    await age(pathOf(orphan));
    await mkdir(join(own, '.leyyo-meta', 'files'), { recursive: true });
    await writeFile(
      join(own, '.leyyo-meta', 'files', 'a.txt.json'),
      JSON.stringify({
        key: 'a.txt',
        hash: live,
        size: 3,
        lastModified: new Date().toISOString(),
        etag: 'e',
        contentType: 'text/plain',
        metadata: {},
      }),
    );
    const bucket = BucketFs.create('old-layout')
      .configure({ name: 'files', root: own, shouldCreate: true, sweep: { intervalMs: 0 } })
      .attach();
    await bucket.connect();
    const marker = join(own, '.leyyo-meta', 'files', '.leyyo-layout');
    // The sweep of connect runs in the background.
    await testTool.until(async () => (await stat(marker).catch(() => undefined)) !== undefined, {
      timeoutMs: 1000,
      intervalMs: 20,
    });
    const meta = JSON.parse(
      await readFile(join(own, '.leyyo-meta', 'files', 'a.txt.json'), 'utf8'),
    ) as { file?: string; etag: string };
    assert.ok(meta.file?.startsWith(`${live}-`));
    assert.equal(meta.etag, 'e');
    testMatch.same(await readdir(join(own, 'files', live.slice(0, 3), live.slice(3, 6))), [
      meta.file,
    ]);
    testMatch.same(await readdir(join(own, 'files', orphan.slice(0, 3), orphan.slice(3, 6))), []);
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'old');
    testMatch.same(await readdir(join(own, '.leyyo-intents', 'files')), []);
    // Done once: the marker stops the pass.
    testMatch.like(await bucket.sweep(), { migratedObjects: 0, dataFiles: 0, hasMore: false });
    await bucket.close();
  });

  test('[bucket-t141] the pass over the old layout goes limit entries a sweep and keeps a young old data file for a later pass', async () => {
    const own = vitestKit.tempFolder({}).path;
    const hashOf = (key: string): string => createHash('sha1').update(key).digest('hex');
    const pathOf = (hash: string): string =>
      join(own, 'files', hash.slice(0, 3), hash.slice(3, 6), hash);
    await mkdir(join(own, '.leyyo-meta', 'files'), { recursive: true });
    for (const key of ['a.txt', 'b.txt']) {
      const hash = hashOf(key);
      await mkdir(join(own, 'files', hash.slice(0, 3), hash.slice(3, 6)), { recursive: true });
      await writeFile(pathOf(hash), key);
      await writeFile(
        join(own, '.leyyo-meta', 'files', `${key}.json`),
        JSON.stringify({
          key,
          hash,
          size: key.length,
          lastModified: new Date().toISOString(),
          etag: key,
          contentType: 'text/plain',
          metadata: {},
        }),
      );
    }
    // Young: maybe a write of the old code still under way, so it stays.
    const young = hashOf('young.txt');
    await mkdir(join(own, 'files', young.slice(0, 3), young.slice(3, 6)), { recursive: true });
    await writeFile(pathOf(young), 'under way');
    const bucket = BucketFs.create('old-layout-steps')
      .configure({
        name: 'files',
        root: own,
        shouldCreate: true,
        sweep: { intervalMs: 0, limit: 1 },
      })
      .attach();
    await bucket.connect();
    // Every sweep looks at one entry at most: one object moved or one data file deleted.
    const sweepAll = async (): Promise<void> => {
      for (let index = 0; index < 50; index++) {
        const result = await bucket.sweep();
        assert.ok(result.migratedObjects + result.dataFiles <= 1);
        if (!result.hasMore) {
          return;
        }
        await testTool.settle(5);
      }
    };
    await sweepAll();
    for (const key of ['a.txt', 'b.txt']) {
      assert.equal(new TextDecoder().decode(await bucket.read(key)), key);
      assert.ok(
        !(
          await readdir(join(own, 'files', hashOf(key).slice(0, 3), hashOf(key).slice(3, 6)))
        ).includes(hashOf(key)),
      );
    }
    assert.equal(await readFile(pathOf(young), 'utf8'), 'under way');
    const marker = join(own, '.leyyo-meta', 'files', '.leyyo-layout');
    assert.equal(await stat(marker).catch(() => undefined), undefined);
    // Once old enough, the next pass deletes it and the marker ends the passes.
    await age(pathOf(young));
    await sweepAll();
    assert.equal(await stat(pathOf(young)).catch(() => undefined), undefined);
    assert.notEqual(await stat(marker).catch(() => undefined), undefined);
    await bucket.close();
  });

  test('[bucket-t142] a write or a delete that lands while the sweep moves an object of the old layout wins', async () => {
    const own = vitestKit.tempFolder({}).path;
    const hashOf = (key: string): string => createHash('sha1').update(key).digest('hex');
    const metaOf = (key: string): string => join(own, '.leyyo-meta', 'files', `${key}.json`);
    await mkdir(join(own, '.leyyo-meta', 'files'), { recursive: true });
    for (const key of ['a.txt', 'b.txt', 'c.txt']) {
      const hash = hashOf(key);
      await mkdir(join(own, 'files', hash.slice(0, 3), hash.slice(3, 6)), { recursive: true });
      await writeFile(join(own, 'files', hash.slice(0, 3), hash.slice(3, 6), hash), 'old');
      await writeFile(
        metaOf(key),
        JSON.stringify({
          key,
          hash,
          size: 3,
          lastModified: new Date().toISOString(),
          etag: key,
          contentType: 'text/plain',
          metadata: {},
        }),
      );
    }
    // The bucket, once attached; the files call it from inside a rename.
    const ref: { bucket?: BucketFs } = {};
    // What lands in the window, once per key: a.txt is written before its metadata is taken
    // aside (the sweep's first rename of it), b.txt written and c.txt deleted before the moved
    // metadata goes into place.
    const races = new Map<string, (from: string, to: string) => boolean>([
      ['a.txt', (from, to) => from === metaOf('a.txt') || to === metaOf('a.txt')],
      ['b.txt', (_from, to) => to === metaOf('b.txt')],
      ['c.txt', (_from, to) => to === metaOf('c.txt')],
    ]);
    const files: BucketFsFiles = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      rename: async (from: string, to: string, canOverwrite: boolean): Promise<void> => {
        for (const [key, isWindow] of races) {
          const bucket = ref.bucket;
          if (bucket !== undefined && isWindow(from, to)) {
            races.delete(key);
            if (key === 'c.txt') {
              await bucket.delete(key);
            } else {
              await bucket.put(key, 'new');
            }
          }
        }
        await bucketFsLocalFiles.rename(from, to, canOverwrite);
      },
    });
    const setup = FilesFs.over('old-layout-race', files).configure({
      name: 'files',
      root: own,
      shouldCreate: true,
      sweep: { intervalMs: 0 },
    });
    const bucket = setup.attach();
    ref.bucket = bucket;
    await bucket.connect();
    const marker = join(own, '.leyyo-meta', 'files', '.leyyo-layout');
    await testTool.until(async () => (await stat(marker).catch(() => undefined)) !== undefined, {
      timeoutMs: 1000,
      intervalMs: 20,
    });
    assert.equal(races.size, 0);
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'new');
    assert.equal(new TextDecoder().decode(await bucket.read('b.txt')), 'new');
    assert.equal(await bucket.exists('c.txt'), false);
    for (const key of ['a.txt', 'b.txt']) {
      const meta = JSON.parse(await readFile(metaOf(key), 'utf8')) as { file: string };
      const hash = hashOf(key);
      testMatch.same(await readdir(join(own, 'files', hash.slice(0, 3), hash.slice(3, 6))), [
        meta.file,
      ]);
    }
    testMatch.same(await readdir(join(own, '.leyyo-moves', 'files')), []);
    await bucket.close();
  });

  test('[bucket-t143] metadata a crashed move left out of place goes back with the next pass, which then moves the object', async () => {
    const own = vitestKit.tempFolder({}).path;
    const hash = createHash('sha1').update('a.txt').digest('hex');
    const folder = join(own, 'files', hash.slice(0, 3), hash.slice(3, 6));
    await mkdir(folder, { recursive: true });
    await mkdir(join(own, '.leyyo-meta', 'files'), { recursive: true });
    await mkdir(join(own, '.leyyo-moves', 'files'), { recursive: true });
    await writeFile(join(folder, hash), 'old');
    const meta = {
      key: 'a.txt',
      hash,
      size: 3,
      lastModified: new Date().toISOString(),
      etag: 'e',
      contentType: 'text/plain',
      metadata: {},
    };
    // A move that ended between taking the metadata out of place and putting it back.
    await writeFile(join(own, '.leyyo-moves', 'files', `${hash}.old`), JSON.stringify(meta));
    await writeFile(
      join(own, '.leyyo-moves', 'files', `${hash}.new`),
      JSON.stringify({ ...meta, file: `${hash}-00000000-0000-4000-8000-000000000000` }),
    );
    await age(join(own, '.leyyo-moves', 'files', `${hash}.new`));
    const bucket = BucketFs.create('old-layout-crash')
      .configure({ name: 'files', root: own, shouldCreate: true, sweep: { intervalMs: 0 } })
      .attach();
    await bucket.connect();
    const marker = join(own, '.leyyo-meta', 'files', '.leyyo-layout');
    await testTool.until(async () => (await stat(marker).catch(() => undefined)) !== undefined, {
      timeoutMs: 1000,
      intervalMs: 20,
    });
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'old');
    const now = JSON.parse(
      await readFile(join(own, '.leyyo-meta', 'files', 'a.txt.json'), 'utf8'),
    ) as { file?: string };
    assert.ok(now.file?.startsWith(`${hash}-`));
    testMatch.same(await readdir(join(own, '.leyyo-moves', 'files')), []);
    testMatch.same(await readdir(folder), [now.file]);
    await bucket.close();
  });
});

describe('list', () => {
  /** A bucket over the local files that counts the metadata files it reads. */
  async function counted(name: string): Promise<{ bucket: BucketFs; reads: () => number }> {
    let count = 0;
    const files: BucketFsFiles = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      readFile: (path: string) => {
        if (path.endsWith('.json')) {
          count += 1;
        }
        return bucketFsLocalFiles.readFile(path);
      },
    });
    const bucket = FilesFs.over(name, files)
      .configure({ name: 'files', root: vitestKit.tempFolder({}).path, shouldCreate: true })
      .attach();
    await bucket.connect();
    return { bucket, reads: () => count };
  }

  /** Every page of a list, joined: its keys and groups in order, and the number of pages. */
  async function pagesOf(
    bucket: BucketFs,
    options: { prefix?: string; delimiter?: string; limit: number },
  ): Promise<{ entries: string[]; pages: number }> {
    const entries: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await bucket.list({ ...options, ...(cursor === undefined ? {} : { cursor }) });
      pages += 1;
      entries.push(...page.items.map((i) => i.key), ...page.prefixes.map((p) => `[${p}]`));
      cursor = page.cursor;
    } while (cursor !== undefined && pages < 100);
    return { entries, pages };
  }

  test('[bucket-t144] a page walks the folders in key order and reads only the metadata it needs', async () => {
    const { bucket, reads } = await counted('list-lazy');
    for (let index = 0; index < 30; index += 1) {
      await bucket.put(`z/${String(index).padStart(2, '0')}.txt`, 'x');
    }
    await bucket.put('a.txt', 'x');
    await bucket.put('b/c.txt', 'x');
    const before = reads();
    const page = await bucket.list({ limit: 2 });
    testMatch.same(
      page.items.map((i) => i.key),
      ['a.txt', 'b/c.txt'],
    );
    assert.ok(page.cursor !== undefined);
    // The two keys of the page and the one that tells there is more; never the 30 under z/.
    assert.ok(reads() - before <= 3);
    const grouped = await bucket.list({ delimiter: '/', limit: 10 });
    testMatch.same(grouped.prefixes, ['b/', 'z/']);
    await bucket.close();
  });

  test('[bucket-t145] pages keep the order and cursors of the pager for keys that sort around folders', async () => {
    const { bucket } = await counted('list-order');
    const keys = [
      'a',
      'a!b',
      'a/b',
      'a/b/c',
      'a/c',
      'a0',
      'a.json/x',
      'a.json',
      'a.json~/y',
      'b/x/1',
      'b/x/2',
      'b/y',
      'c',
    ];
    for (const key of keys) {
      await bucket.put(key, 'x');
    }
    const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const limit of [1, 2, 3, 1000]) {
      testMatch.same((await pagesOf(bucket, { limit })).entries, sorted);
      testMatch.same((await pagesOf(bucket, { prefix: 'a', limit })).entries, sorted.slice(0, 9));
      testMatch.same(
        (await pagesOf(bucket, { delimiter: '/', limit })).entries.sort(),
        ['a', 'a!b', 'a.json', 'a0', 'c', '[a.json/]', '[a.json~/]', '[a/]', '[b/]'].sort(),
      );
      testMatch.same(
        (await pagesOf(bucket, { prefix: 'b/', delimiter: '/', limit })).entries.sort(),
        ['b/y', '[b/x/]'].sort(),
      );
    }
    await bucket.close();
  });
});

describe('a write in flight', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t323] a multipart object takes an etag of the form S3 gives it, from the tags of its parts', async () => {
    const bucket = BucketFs.create('multipart-etag')
      .configure({ name: 'multipart-etag', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    // The tag of a part: the first 16 bytes of its SHA-256 (`bucketDigest.tagOf`).
    const tag = (bytes: Uint8Array): Buffer =>
      createHash('sha256').update(bytes).digest().subarray(0, 16);
    const first = new Uint8Array(bucket.partLimits.minPartBytes).fill(97);
    const second = new TextEncoder().encode('tail');
    const upload = await bucket.startMultipart('parts/etag.txt');
    const one = await bucket.putPart(upload, 1, first);
    const two = await bucket.putPart(upload, 2, second);
    assert.equal(one.etag, tag(first).toString('hex'));
    await bucket.completeMultipart(upload, [one, two]);
    const whole = createHash('md5')
      .update(Buffer.concat([tag(first), tag(second)]))
      .digest('hex');
    testMatch.like(await bucket.stat('parts/etag.txt'), {
      size: first.byteLength + second.byteLength,
      etag: `${whole}-2`,
    });
    await bucket.close();
  });

  test('[bucket-t340] a part written before the tags, an MD5 in its name, completes with the upload', async () => {
    const bucket = BucketFs.create('multipart-older')
      .configure({ name: 'multipart-older', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    const first = new Uint8Array(bucket.partLimits.minPartBytes).fill(98);
    const upload = await bucket.startMultipart('parts/older.txt');
    const one = await bucket.putPart(upload, 1, first);
    // As the older version left it: the part under the MD5 of its bytes, which the caller keeps.
    const md5 = createHash('md5').update(first).digest('hex');
    const temporary = join(root, '.leyyo-tmp');
    const name = `mp-${upload.uploadId}-00001-`;
    await rename(join(temporary, `${name}${one.etag}`), join(temporary, `${name}${md5}`));
    const two = await bucket.putPart(upload, 2, new TextEncoder().encode('tail'));
    await bucket.completeMultipart(upload, [{ ...one, etag: md5 }, two]);
    const read = await bucket.read('parts/older.txt', { maxBytes: first.byteLength + 4 });
    assert.equal(read.byteLength, first.byteLength + 4);
    assert.equal(read[0], 98);
    assert.equal(Buffer.from(read.subarray(first.byteLength)).toString(), 'tail');
    const whole = createHash('md5')
      .update(Buffer.concat([Buffer.from(md5, 'hex'), Buffer.from(two.etag, 'hex')]))
      .digest('hex');
    testMatch.like(await bucket.stat('parts/older.txt'), { etag: `${whole}-2` });
    await bucket.close();
  });

  test('[bucket-t342] a put of bytes, or of a stream in one large chunk, has the MD5 of the content as its etag', async () => {
    const bucket = BucketFs.create('put-etag')
      .configure({ name: 'put-etag', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    // More than the slices the hash is fed in, and not a multiple of them.
    const bytes = new Uint8Array(3 * 1024 * 1024 + 5).map((_, index) => index % 253);
    const md5 = createHash('md5').update(bytes).digest('hex');
    assert.equal((await bucket.put('etag/bytes.bin', bytes)).etag, md5);
    assert.equal((await bucket.put('etag/stream.bin', ReadableStream.from([bytes]))).etag, md5);
    testMatch.like(await bucket.stat('etag/bytes.bin'), { size: bytes.byteLength, etag: md5 });
    testMatch.same(await bucket.read('etag/stream.bin', { maxBytes: bytes.byteLength }), bytes);
    await bucket.close();
  });

  test('[bucket-t343] a completion copies the parts whole, with the concat of the file system and without it', async () => {
    const piece = (size: number, seed: number): Uint8Array =>
      new Uint8Array(size).map((_, index) => (index + seed) % 251);
    const sizes = [5 * 1024 * 1024, 5 * 1024 * 1024 + 1_500_000, 3];
    const etags: string[] = [];
    // The second bucket runs over a file system without `concat`, as the SFTP one is.
    const plain = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      concat: undefined,
    });
    for (const setup of [BucketFs.create('concat'), FilesFs.over('no-concat', plain)]) {
      const bucket = setup.configure({ name: 'concat', root, shouldCreate: true }).attach();
      await bucket.connect();
      const upload = await bucket.startMultipart('parts/concat.bin');
      const parts = [];
      for (const [index, size] of sizes.entries()) {
        parts.push(await bucket.putPart(upload, index + 1, piece(size, index)));
      }
      const done = await bucket.completeMultipart(upload, parts);
      etags.push(done.etag);
      const whole = Buffer.concat(sizes.map((size, index) => piece(size, index)));
      const read = await bucket.read('parts/concat.bin', { maxBytes: whole.byteLength });
      assert.equal(Buffer.compare(read, whole), 0);
      testMatch.like(await bucket.stat('parts/concat.bin'), {
        size: whole.byteLength,
        etag: done.etag,
      });
      // The parts are gone with the completion.
      const left = await readdir(join(root, '.leyyo-tmp'));
      assert.equal(left.filter((n) => n.startsWith(`mp-${upload.uploadId}`)).length, 0);
      await bucket.close();
    }
    assert.equal(etags[0], etags[1]);
  });

  test('[bucket-t344] a completion that stalls fails within requestTimeoutMs and leaves the parts, which complete later', async () => {
    let isHung = true;
    const stalling = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      concat: ((sources, target, options) =>
        isHung
          ? options.within(new Promise<number>(() => undefined))
          : bucketFsLocalFiles.concat?.(sources, target, options)) as BucketFsFiles['concat'],
    });
    const bucket = FilesFs.over('stalled-completion', stalling)
      // Long enough for the real requests on a loaded machine; the copy then hangs for good.
      .configure({ name: 'stalled', root, shouldCreate: true, requestTimeoutMs: 1_000 })
      .attach();
    await bucket.connect();
    const upload = await bucket.startMultipart('parts/stalled.txt');
    const part = await bucket.putPart(upload, 1, new TextEncoder().encode('whole'));
    assert.ok(
      (await testTool.rejectionOf(bucket.completeMultipart(upload, [part]))) instanceof
        BucketTimeoutError,
    );
    assert.equal(await bucket.exists('parts/stalled.txt'), false);
    isHung = false;
    await bucket.completeMultipart(upload, [part]);
    assert.equal(Buffer.from(await bucket.read('parts/stalled.txt')).toString(), 'whole');
    await bucket.close();
  });

  test('[bucket-t367] a full disk and too many open files never take the connection down', async () => {
    config.load({ sources: [testTool.source()] });
    onTestFinished(async () => {
      connections.$testReset();
      config.$testReset();
      await testResets.$testRun();
    });
    let code: string | undefined;
    const files = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      writeFile: (path: string, text: string) =>
        code === undefined
          ? bucketFsLocalFiles.writeFile(path, text)
          : Promise.reject(Object.assign(new Error(code), { code })),
    });
    const bucket = FilesFs.over('limits', files)
      .configure({ name: 'limits', root, shouldCreate: true })
      .optional()
      .attach();
    const host = new BucketHost();
    await host.connect();
    onTestFinished(() => host.close());
    await bucket.put('a.txt', 'kept');
    for (const [given, cls] of [
      ['ENOSPC', BucketFullError],
      ['EDQUOT', BucketFullError],
      ['EMFILE', BucketStorageError],
      ['ENFILE', BucketStorageError],
    ] as const) {
      code = given;
      const failure = await testTool.rejectionOf(bucket.put('b.txt', 'x'));
      assert.ok(failure instanceof cls, given);
      assert.equal(connections.find('bucket', 'limits')?.isUp, true, given);
      // Reads go on.
      assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'kept');
    }
  });

  test('[bucket-t368] an object overwritten between its metadata and its data is read and copied as the new one', async () => {
    // Two processes on one root: the other one replaces the object once the metadata is read.
    const other = BucketFs.create('overwriter')
      .configure({ name: 'overwrite', root, shouldCreate: true })
      .attach();
    await other.connect();
    let overwrites = 0;
    const replaced = async (): Promise<void> => {
      if (overwrites > 0) {
        overwrites -= 1;
        await other.put('a.txt', `new ${String(overwrites)}`, { contentType: 'text/new' });
      }
    };
    const files = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      readFile: async (path: string) => {
        const text = await bucketFsLocalFiles.readFile(path);
        await replaced();
        return text;
      },
    });
    const bucket = FilesFs.over('reader', files)
      .configure({ name: 'overwrite', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await other.put('a.txt', 'old', { contentType: 'text/old' });
    overwrites = 2;
    const object = await bucket.get('a.txt');
    assert.equal(await new Response(object.body).text(), 'new 0');
    assert.equal(object.info.contentType, 'text/new');
    overwrites = 1;
    await other.put('a.txt', 'old', { contentType: 'text/old' });
    await bucket.copy('a.txt', 'b.txt');
    assert.equal(new TextDecoder().decode(await other.read('b.txt')), 'new 0');
    testMatch.like(await other.stat('b.txt'), { contentType: 'text/new', size: 5 });
    await bucket.close();
    await other.close();
  });

  test('[bucket-t374] on a file system that ignores case a key that is another one but for its case is refused', async () => {
    const probe = join(root, 'Case-Probe');
    await writeFile(probe, '');
    const isCaseBlind = await stat(join(root, 'case-probe')).then(
      () => true,
      () => false,
    );
    const bucket = BucketFs.create('twins')
      .configure({ name: 'twins', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('Docs/Report.pdf', 'A');
    const twins = ['Docs/report.pdf', 'docs/Report.pdf', 'docs/other.pdf'];
    if (isCaseBlind) {
      for (const twin of twins) {
        const failure = await testTool.rejectionOf(bucket.put(twin, 'B'));
        assert.ok(failure instanceof BucketInputError, twin);
        testMatch.like(failure.params, { field: 'key', reason: 'case-twin', key: twin });
      }
      await assert.rejects(bucket.copy('Docs/Report.pdf', 'Docs/REPORT.pdf'), BucketInputError);
    } else {
      for (const twin of twins) {
        await bucket.put(twin, 'B');
      }
    }
    assert.equal(new TextDecoder().decode(await bucket.read('Docs/Report.pdf')), 'A');
    // The same key again, and a new one beside it, are written.
    await bucket.put('Docs/Report.pdf', 'C');
    await bucket.put('Docs/Other.txt', 'D');
    assert.equal(new TextDecoder().decode(await bucket.read('Docs/Report.pdf')), 'C');
    await bucket.close();
  });

  test('[bucket-t375] parts written side by side never meet half a record, and a part of an upload that is gone brings nothing back', async () => {
    const bucket = BucketFs.create('parts')
      .configure({ name: 'parts', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    const upload = await bucket.startMultipart('a.bin');
    const bytes = new Uint8Array(1024);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < 800) {
        next += 1;
        await bucket.putPart(upload, next, bytes);
      }
    };
    await Promise.all(Array.from({ length: 16 }, worker));
    await bucket.abortMultipart(upload);

    // The upload is aborted while a part is being written.
    const stop: { run?: () => Promise<void> } = {};
    const files = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      rename: async (from: string, to: string, canOverwrite: boolean) => {
        await stop.run?.();
        await bucketFsLocalFiles.rename(from, to, canOverwrite);
      },
    });
    const slow = FilesFs.over('parts-slow', files)
      .configure({ name: 'parts', root, shouldCreate: true })
      .attach();
    await slow.connect();
    const gone = await slow.startMultipart('b.bin');
    stop.run = () => bucket.abortMultipart(gone);
    await assert.rejects(slow.putPart(gone, 1, bytes), BucketObjectNotFoundError);
    const left = await readdir(join(root, '.leyyo-tmp'));
    testMatch.same(
      left.filter((f) => f.includes(gone.uploadId)),
      [],
    );
    await slow.close();
    await bucket.close();
  });

  test('[bucket-t376] a file system that hangs gets no more requests after two, and is used again once it answers', async () => {
    let isHung = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    const files = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      readFile: async (path: string) => {
        if (isHung) {
          requests += 1;
          await gate;
        }
        return bucketFsLocalFiles.readFile(path);
      },
    });
    const bucket = FilesFs.over('hanging', files)
      .configure({ name: 'hanging', root, shouldCreate: true, requestTimeoutMs: 30 })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', 'kept');
    isHung = true;
    // Each request that hangs holds one of the few threads of Node's file and DNS work.
    await assert.rejects(bucket.stat('a.txt'), BucketTimeoutError);
    await assert.rejects(bucket.stat('a.txt'), BucketTimeoutError);
    await assert.rejects(bucket.stat('a.txt'), BucketUnavailableError);
    await assert.rejects(bucket.ping(), BucketUnavailableError);
    assert.equal(requests, 2);
    isHung = false;
    release();
    await testTool.settle(10);
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'kept');
    await bucket.close();
  });

  test('[bucket-t314] a reader sees the old object whole while a new one is written, never half a file', async () => {
    const bucket = BucketFs.create('in-flight')
      .configure({ name: 'in-flight', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    const old = await bucket.put('a.txt', 'old body');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let isHalfWritten = false;
    async function* body(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode('new ');
      isHalfWritten = true;
      await gate;
      yield new TextEncoder().encode('and longer body');
    }
    const writing = bucket.put('a.txt', body());
    await testTool.until(() => isHalfWritten, { timeoutMs: 1000, intervalMs: 5 });
    await testTool.settle(20);
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'old body');
    testMatch.like(await bucket.stat('a.txt'), { size: 8, etag: old.etag });
    release();
    await writing;
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'new and longer body');
    await bucket.close();
  });
});
