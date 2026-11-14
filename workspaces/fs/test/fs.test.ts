import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketInputError,
  BucketNotFoundError,
  buckets,
  BucketTimeoutError,
  BucketUnavailableError,
  type BucketSettings,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import {
  BUCKET_FS_CONFIG,
  BucketFs,
  BucketFsConfig,
  type BucketFsFiles,
  BucketFsLinkConfig,
  bucketFsLocalFiles,
  type BucketFsOptions,
  BucketFsSetup,
} from '@leyyo/bucket-fs';

const root = await mkdtemp(join(tmpdir(), 'leyyo-bucket-fs-'));
const secret = 'a-test-secret-of-at-least-32-characters';
let main: BucketFs | undefined;

afterAll(async () => {
  buckets.$testReset();
  await rm(root, { recursive: true, force: true });
});

/** The error a promise rejects with, or `undefined`. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (e: unknown) => e,
  );
}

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
    const checked = bucket.checkLink(url, init.method === 'GET' ? 'get' : 'put');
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

describe('[2.1] root', () => {
  it('[2.1.1] a missing root fails the start and is never created', async () => {
    const missing = join(root, 'not-mounted');
    const bucket = BucketFs.create('missing')
      .configure({ name: 'files', root: missing, shouldCreate: true })
      .attach();
    expect(await rejectionOf(bucket.connect())).toBeInstanceOf(BucketNotFoundError);
    expect(await stat(missing).catch(() => undefined)).toBeUndefined();
  });

  it('[2.1.2] a root that is a file fails the start', async () => {
    const file = join(root, 'a-file');
    await writeFile(file, 'x');
    const bucket = BucketFs.create('file-root')
      .configure({ name: 'files', root: file, shouldCreate: true })
      .attach();
    expect(await rejectionOf(bucket.connect())).toBeInstanceOf(BucketNotFoundError);
  });

  it('[2.1.3] a root that is not writable fails the start', async () => {
    const locked = join(root, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o555);
    try {
      const bucket = BucketFs.create('locked')
        .configure({ name: 'files', root: locked, shouldCreate: true })
        .attach();
      expect(await rejectionOf(bucket.connect())).toBeInstanceOf(BucketAuthenticationError);
    } finally {
      await chmod(locked, 0o755);
    }
  });

  it('[2.1.4] without shouldCreate a missing bucket folder fails the start', async () => {
    const bucket = BucketFs.create('no-bucket').configure({ name: 'nothing', root }).attach();
    expect(await rejectionOf(bucket.connect())).toBeInstanceOf(BucketNotFoundError);
    expect(await stat(join(root, 'nothing')).catch(() => undefined)).toBeUndefined();
  });

  it('[2.1.5] requireMount refuses a root that is not a mount point', async () => {
    const bucket = BucketFs.create('unmounted')
      .configure({ name: 'files', root, requireMount: true, shouldCreate: true })
      .attach();
    expect(await rejectionOf(bucket.connect())).toBeInstanceOf(BucketUnavailableError);
  });

  it('[2.1.6] requireMount takes a root on another device than its parent', async () => {
    const mounted = withStat(async (path) => {
      const found = await bucketFsLocalFiles.stat(path);
      return found === undefined || path !== root ? found : { ...found, device: -1 };
    });
    const bucket = FilesFs.over('mounted', mounted)
      .configure({ name: 'mounted', root, requireMount: true, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.ping();
    expect(bucket.isConnected).toBe(true);
    await bucket.close();
  });

  it('[2.1.7] ping fails within requestTimeoutMs when the file system hangs', async () => {
    let isHung = false;
    const hanging = withStat((path) =>
      isHung ? new Promise(() => undefined) : bucketFsLocalFiles.stat(path),
    );
    const bucket = FilesFs.over('hanging', hanging)
      .configure({ name: 'hanging', root, shouldCreate: true, requestTimeoutMs: 50 })
      .attach();
    await bucket.connect();
    isHung = true;
    expect(await rejectionOf(bucket.ping())).toBeInstanceOf(BucketTimeoutError);
    await bucket.close();
  });

  it('[2.1.8] the checks leave only .leyyo-tmp and the bucket folders in the root', async () => {
    const own = await mkdtemp(join(tmpdir(), 'leyyo-bucket-fs-own-'));
    try {
      const bucket = BucketFs.create('own')
        .configure({ name: 'files', root: own, shouldCreate: true })
        .attach();
      await bucket.connect();
      await bucket.ping();
      expect((await readdir(own)).sort()).toEqual(['.leyyo-meta', '.leyyo-tmp', 'files']);
      expect(await readdir(join(own, '.leyyo-tmp'))).toEqual([]);
      await bucket.close();
    } finally {
      await rm(own, { recursive: true, force: true });
    }
  });
});

describe('[2.2] layout', () => {
  it('[2.2.1] an object is at the hash path of its full key, its metadata at the key', async () => {
    const bucket = BucketFs.create('layout')
      .configure({ name: 'layout', root, prefix: 'tenants/acme', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('docs/a.txt', 'hello', { contentType: 'text/plain' });
    const hash = createHash('sha1').update('tenants/acme/docs/a.txt').digest('hex');
    const path = join(root, 'layout', hash.slice(0, 3), hash.slice(3, 6), hash);
    expect(await readFile(path, 'utf8')).toBe('hello');
    const metaPath = join(root, '.leyyo-meta', 'layout', 'tenants', 'acme', 'docs', 'a.txt.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    expect(meta).toMatchObject({ key: 'tenants/acme/docs/a.txt', hash, size: 5 });
    await bucket.delete('docs/a.txt');
    expect(await stat(path).catch(() => undefined)).toBeUndefined();
    expect(await stat(metaPath).catch(() => undefined)).toBeUndefined();
    await bucket.close();
  });

  it('[2.2.2] a key can be an object and a folder at once, also beside a .json segment', async () => {
    const bucket = BucketFs.create('both')
      .configure({ name: 'both', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('a', '1');
    await bucket.put('a/b', '2');
    await bucket.put('a.json/b', '3');
    await bucket.put('a.json~/c', '4');
    expect(new TextDecoder().decode(await bucket.read('a'))).toBe('1');
    expect(new TextDecoder().decode(await bucket.read('a.json/b'))).toBe('3');
    expect(new TextDecoder().decode(await bucket.read('a.json~/c'))).toBe('4');
    const page = await bucket.list();
    expect(page.items.map((i) => i.key)).toEqual(['a', 'a.json/b', 'a.json~/c', 'a/b']);
    await bucket.deleteMany(['a', 'a/b', 'a.json/b', 'a.json~/c']);
    expect((await bucket.list()).items).toEqual([]);
    await bucket.close();
  });

  it('[2.2.3] a file put into the bucket folder by other means is not an object', async () => {
    const bucket = BucketFs.create('foreign')
      .configure({ name: 'foreign', root, shouldCreate: true })
      .attach();
    await bucket.connect();
    await writeFile(join(root, 'foreign', 'dropped.txt'), 'x');
    expect(await bucket.exists('dropped.txt')).toBe(false);
    expect((await bucket.list()).items).toEqual([]);
    await bucket.close();
  });

  it('[2.2.4] a list prefix never walks out of the bucket with ..', async () => {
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
      expect(await rejectionOf(bucket.list({ prefix })), prefix).toBeInstanceOf(BucketInputError);
    }
    expect((await bucket.list()).items).toEqual([]);
    await other.delete('secret.txt');
    await bucket.close();
    await other.close();
  });
});

describe('[2.3] config', () => {
  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[2.3.1] the main bucket reads BUCKET_FS_*, another name its own keys', () => {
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
    expect(files.$leyyo.options()).toMatchObject({
      name: 'files',
      root: '/var/data',
      requireMount: true,
      link: { baseUrl: 'https://files.example.com/files', secret },
    });
    expect(files.hasLinks).toBe(true);
    expect(reports.$leyyo.options()).toMatchObject({ name: 'reports', root: '/mnt/reports' });
    expect(reports.$leyyo.options().requireMount).toBeUndefined();
    expect(reports.hasLinks).toBe(false);
    expect(reports.prefix).toBe('tenants/acme');
  });
});

describe('[2.4] links', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  /** A file system bucket with links. */
  function linked(name: string, prefix: string, baseUrl: string): BucketFs {
    return BucketFs.create(name)
      .configure({ name: 'links', root, prefix, shouldCreate: true, link: { baseUrl, secret } })
      .attach();
  }

  it('[2.4.1] a link of one connection does not open another that shares the secret', async () => {
    const acme = linked('acme', 'tenants/acme', 'https://files.example.com/files');
    const globex = linked('globex', 'tenants/globex', 'https://files.example.com/files');
    await acme.connect();
    await globex.connect();
    const url = await acme.signUrl('report.pdf');
    expect(acme.checkLink(url, 'get')?.key).toBe('report.pdf');
    expect(globex.checkLink(url, 'get')).toBeUndefined();
    const put = await acme.signUrl('report.pdf', { method: 'put', contentType: 'text/plain' });
    expect(globex.checkLink(put, 'put')).toBeUndefined();
  });

  it('[2.4.2] a link of one route does not open another route', async () => {
    const one = linked('route-one', 'shared', 'https://files.example.com/one');
    const two = linked('route-two', 'shared', 'https://files.example.com/two');
    await one.connect();
    await two.connect();
    const url = (await one.signUrl('a.txt')).replace('/one/', '/two/');
    expect(two.checkLink(url, 'get')).toBeUndefined();
  });

  it('[2.4.3] a URL that does not parse is refused, not thrown', async () => {
    const bucket = linked('broken-url', 'broken', 'https://files.example.com/files');
    await bucket.connect();
    expect(bucket.checkLink('http://[', 'get')).toBeUndefined();
    expect(bucket.checkLink('//[::1', 'get')).toBeUndefined();
  });

  it('[2.4.4] a relative link.baseUrl stops the start', async () => {
    const bucket = linked('relative', 'relative', '/files');
    const error = await rejectionOf(bucket.connect());
    expect(error).toBeInstanceOf(DeveloperError);
    expect((error as DeveloperError).params).toMatchObject({ option: 'link.baseUrl' });
  });

  it('[2.4.5] a get link answers as an attachment with nosniff; a put link binds a type', async () => {
    const bucket = linked('headers', 'headers', 'https://files.example.com/files');
    await bucket.connect();
    expect(bucket.checkLink(await bucket.signUrl('a.html'), 'get')?.headers).toEqual({
      'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff',
    });
    const inline = await bucket.signUrl('a.png', { contentDisposition: 'inline' });
    expect(bucket.checkLink(inline, 'get')?.headers['Content-Disposition']).toBe('inline');
    const put = await bucket.signUrl('a.html', { method: 'put' });
    expect(bucket.checkLink(put, 'put')?.contentType).toBe('application/octet-stream');
    const html = new URL(put);
    html.searchParams.set('type', 'text/html');
    expect(bucket.checkLink(html, 'put')).toBeUndefined();
    html.searchParams.delete('type');
    expect(bucket.checkLink(html, 'put')).toBeUndefined();
  });
});

describe('[2.5] request time', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  it('[2.5.1] every request fails within requestTimeoutMs when the file system hangs', async () => {
    let isHung = false;
    const hanging = Object.assign(Object.create(bucketFsLocalFiles) as BucketFsFiles, {
      readFile: (path: string) =>
        isHung ? new Promise(() => undefined) : bucketFsLocalFiles.readFile(path),
      readdir: (path: string) =>
        isHung ? new Promise(() => undefined) : bucketFsLocalFiles.readdir(path),
      unlink: (path: string) =>
        isHung ? new Promise(() => undefined) : bucketFsLocalFiles.unlink(path),
      createWriteStream: (path: string) =>
        isHung
          ? new Writable({ construct: () => undefined })
          : bucketFsLocalFiles.createWriteStream(path),
    });
    const bucket = FilesFs.over('hung-requests', hanging)
      .configure({ name: 'hung', root, shouldCreate: true, requestTimeoutMs: 50 })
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
      expect(await rejectionOf(call())).toBeInstanceOf(BucketTimeoutError);
    }
    isHung = false;
    await bucket.delete('a.txt');
    await bucket.close();
  });

  it('[2.5.2] a transfer longer than requestTimeoutMs is not cut', async () => {
    const bucket = BucketFs.create('slow')
      .configure({ name: 'slow', root, shouldCreate: true, requestTimeoutMs: 50 })
      .attach();
    await bucket.connect();
    const slow = Readable.from(
      (async function* () {
        for (let index = 0; index < 4; index++) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          yield Buffer.from('x');
        }
      })(),
    );
    await bucket.put('slow.txt', slow);
    expect(new TextDecoder().decode(await bucket.read('slow.txt'))).toBe('xxxx');
    await bucket.delete('slow.txt');
    await bucket.close();
  });
});

describe('[2.6] sealed fields', () => {
  it('[2.6.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketFsConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(['name', 'prefix', 'requireMount', 'root', 'shouldCreate']);
  });
});

describe('[2.7] sealed fields', () => {
  it('[2.7.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketFsLinkConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(['baseUrl', 'secret']);
  });
});
