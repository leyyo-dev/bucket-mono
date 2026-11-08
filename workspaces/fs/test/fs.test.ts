import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { config, envSource } from '@leyyo/core';
import {
  BucketAuthenticationError,
  BucketNotFoundError,
  buckets,
  BucketUnavailableError,
  type BucketSettings,
} from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import {
  BUCKET_FS_CONFIG,
  BucketFs,
  BucketFsConfig,
  bucketFsLocalFiles,
  BucketFsSetup,
  type BucketFsFiles,
  type BucketFsOptions,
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
    expect(await rejectionOf(bucket.ping())).toBeInstanceOf(BucketUnavailableError);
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
