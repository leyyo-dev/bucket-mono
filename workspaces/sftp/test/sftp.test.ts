import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  config,
  ConfigLoadError,
  DeveloperError,
  envSource,
  registry,
  Sealed,
  sourceHookTool,
  type SourceOpened,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite, type BucketSuiteFetch } from '@leyyo/bucket/testing';
import { BucketFs } from '@leyyo/bucket-fs';
import { legacies } from '@leyyo/legacy';
import { LEGACY_SFTP_CONFIG, LegacySftp, type LegacySftpOptions } from '@leyyo/legacy-sftp';
import {
  BUCKET_SFTP_CONFIG,
  BucketSftp,
  BucketSftpConfig,
  type BucketSftpOptions,
} from '@leyyo/bucket-sftp';
import { FAKE_PASSWORD, FAKE_USER, startFakeSshServer, type FakeSshServer } from './server.ts';

// The fake server of the tests runs the shared suite always. The server suite runs when
// BUCKET_SFTP_HOST is set (the my-openssh container: 127.0.0.1, port 2222, user yelmer, root
// leyyo-bucket, made once over SSH), with _PORT, _USER, _PASSWORD, _HOST_FINGERPRINT, _ROOT and
// _NAME. The fallback suite runs when only LEGACY_SFTP_* and BUCKET_SFTP_PASSWORD are set: its
// options come from BUCKET_SFTP_CONFIG, falling back to LEGACY_SFTP_*.
const env = testTool.envOf('BUCKET_SFTP');
const host = env['host'];
const isFallback =
  host === undefined &&
  process.env['LEGACY_SFTP_HOST'] !== undefined &&
  env['password'] !== undefined;
const secret = 'a-test-secret-of-at-least-32-characters';
const ROOT = 'root';

let server: FakeSshServer;

beforeAll(async () => {
  server = await startFakeSshServer();
  await mkdir(join(server.folder, ROOT));
  await writeFile(join(server.folder, 'a-file'), 'x');
});

afterAll(async () => {
  buckets.$testReset();
  legacies.$testReset();
  await server.stop();
});

/** The connection options of the fake server, with `root`. */
function serverOf(root: string = ROOT): LegacySftpOptions & { root: string } {
  return {
    host: '127.0.0.1',
    port: server.port,
    user: FAKE_USER,
    password: FAKE_PASSWORD,
    hostFingerprint: server.fingerprint,
    root,
  };
}

/** Clears every key of both drivers, so the keys of a server run do not reach a config test. */
function clearKeys(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('BUCKET_SFTP_') || key.startsWith('LEGACY_SFTP_')) {
      vi.stubEnv(key, undefined);
    }
  }
}

/** A link answered the way the application's route would: checked, then read or written. */
function routeOf(main: () => BucketSftp | undefined): BucketSuiteFetch {
  return async (url, init) => {
    const empty = { arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
    const bucket = main();
    if (bucket === undefined) {
      return { status: 500, ...empty };
    }
    const checked = bucket.checkLink(url, init.method === 'GET' ? 'get' : 'put');
    if (checked === undefined) {
      return { status: 403, ...empty };
    }
    if (init.method === 'PUT') {
      await bucket.put(checked.key, init.body ?? new Uint8Array(), {
        ...(checked.contentType === undefined ? {} : { contentType: checked.contentType }),
      });
      return { status: 200, ...empty };
    }
    const bytes = await bucket.read(checked.key);
    return { status: 200, arrayBuffer: () => Promise.resolve(bytes.slice().buffer) };
  };
}

/** The shared suite over options; the first bucket answers the links. */
function suiteOver(file: number, options: () => BucketSftpOptions, baseUrl: string): void {
  let main: BucketSftp | undefined;
  bucketSuite(file, {
    attach: (name, prefix) => {
      const bucket = BucketSftp.create(name)
        .configure({ ...options(), prefix, shouldCreate: true, link: { baseUrl, secret } })
        .attach();
      main ??= bucket;
      return bucket;
    },
    fetchLink: routeOf(() => main),
  });
}

suiteOver(2, () => ({ ...serverOf(), name: 'suite' }), 'https://files.example.com/fake');

describe.skipIf(host === undefined)('[3] SFTP server', () => {
  suiteOver(
    3,
    () => ({
      host: host ?? '127.0.0.1',
      port: Number(env['port'] ?? '22'),
      user: env['user'] ?? 'yelmer',
      password: env['password'],
      hostFingerprint: env['hostFingerprint'],
      root: env['root'] ?? 'leyyo-bucket',
      name: env['name'] ?? 'suite',
    }),
    'https://files.example.com/server',
  );
});

describe.skipIf(!isFallback)('[4] SFTP server through LEGACY_SFTP_*', () => {
  let options: BucketSftpOptions | undefined;
  // The keys are read once, through the config of the main bucket; the suite names its buckets.
  const resolve = (): BucketSftpOptions => {
    if (options === undefined) {
      vi.stubEnv('BUCKET_SFTP_NAME', 'suite-fallback');
      const probe = BucketSftp.create().configure(BUCKET_SFTP_CONFIG).$leyyo.build();
      config.load({ sources: [envSource()] });
      options = { ...probe.$leyyo.options() };
      config.$testReset();
      vi.unstubAllEnvs();
    }
    return options;
  };

  afterAll(async () => {
    // The fallback root is the one of the legacy tests: the bucket's folders go away again (the
    // shared ones only when empty).
    const { root, name } = resolve();
    const sftp = LegacySftp.create('cleanup').configure(resolve()).$leyyo.build();
    await sftp.connect();
    const folders = `rm -rf '${name}' '.leyyo-meta/${name}'`;
    await sftp.exec(`${folders}; rmdir .leyyo-meta .leyyo-tmp 2>/dev/null; true`, { cwd: root });
    await sftp.close();
  });

  suiteOver(4, resolve, 'https://files.example.com/fallback');
});

describe('[5.1] root', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  it('[5.1.1] a missing root fails the start and is never created', async () => {
    const bucket = BucketSftp.create('missing')
      .configure({ ...serverOf('not-there'), name: 'files', shouldCreate: true })
      .attach();
    expect(await testTool.rejectionOf(bucket.connect())).toBeInstanceOf(BucketNotFoundError);
    expect(await stat(join(server.folder, 'not-there')).catch(() => undefined)).toBeUndefined();
  });

  it('[5.1.2] a root that is a file fails the start', async () => {
    const bucket = BucketSftp.create('file-root')
      .configure({ ...serverOf('a-file'), name: 'files', shouldCreate: true })
      .attach();
    expect(await testTool.rejectionOf(bucket.connect())).toBeInstanceOf(BucketNotFoundError);
  });

  it('[5.1.3] a root that is not writable fails the start', async () => {
    const locked = join(server.folder, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o555);
    try {
      const bucket = BucketSftp.create('locked')
        .configure({ ...serverOf('locked'), name: 'files', shouldCreate: true })
        .attach();
      expect(await testTool.rejectionOf(bucket.connect())).toBeInstanceOf(
        BucketAuthenticationError,
      );
    } finally {
      await chmod(locked, 0o755);
    }
  });

  it('[5.1.4] without shouldCreate a missing bucket folder fails the start', async () => {
    const bucket = BucketSftp.create('no-bucket')
      .configure({ ...serverOf(), name: 'nothing' })
      .attach();
    expect(await testTool.rejectionOf(bucket.connect())).toBeInstanceOf(BucketNotFoundError);
    expect(await stat(join(server.folder, ROOT, 'nothing')).catch(() => undefined)).toBeUndefined();
  });

  it('[5.1.5] the checks leave only .leyyo-tmp and the bucket folders in the root', async () => {
    await mkdir(join(server.folder, 'own'));
    const bucket = BucketSftp.create('own')
      .configure({ ...serverOf('own'), name: 'files', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.ping();
    const folder = join(server.folder, 'own');
    expect((await readdir(folder)).sort()).toEqual(['.leyyo-meta', '.leyyo-tmp', 'files']);
    expect(await readdir(join(folder, '.leyyo-tmp'))).toEqual([]);
    await bucket.close();
  });

  it('[5.1.6] ping checks the root again: it takes a file and exists', async () => {
    const folder = join(server.folder, 'gone');
    await mkdir(folder);
    const bucket = BucketSftp.create('gone')
      .configure({ ...serverOf('gone'), name: 'files', shouldCreate: true })
      .attach();
    await bucket.connect();
    await chmod(join(folder, '.leyyo-tmp'), 0o555);
    try {
      expect(await testTool.rejectionOf(bucket.ping())).toBeInstanceOf(BucketAuthenticationError);
    } finally {
      await chmod(join(folder, '.leyyo-tmp'), 0o755);
    }
    await bucket.ping();
    await rm(folder, { recursive: true });
    expect(await testTool.rejectionOf(bucket.ping())).toBeInstanceOf(BucketNotFoundError);
    expect(await stat(folder).catch(() => undefined)).toBeUndefined();
    await bucket.close();
  });

  it('[5.1.7] ping and requests fail within requestTimeoutMs when the server hangs', async () => {
    const bucket = BucketSftp.create('hanging')
      .configure({ ...serverOf(), name: 'hanging', shouldCreate: true, requestTimeoutMs: 100 })
      .attach();
    await bucket.connect();
    server.hang(true);
    try {
      expect(await testTool.rejectionOf(bucket.ping())).toBeInstanceOf(BucketTimeoutError);
      expect(await testTool.rejectionOf(bucket.exists('a'))).toBeInstanceOf(BucketTimeoutError);
    } finally {
      server.hang(false);
    }
    await bucket.close();
  });

  it('[5.1.8] requireMount does not apply', async () => {
    const options = { ...serverOf(), name: 'mount', shouldCreate: true, requireMount: true };
    const bucket = BucketSftp.create('mount').configure(options).attach();
    await bucket.connect();
    await bucket.ping();
    expect(bucket).toBeInstanceOf(BucketFs);
    await bucket.close();
  });

  it('[5.1.9] put, get, list, copy and delete fail within requestTimeoutMs when the server hangs', async () => {
    const bucket = BucketSftp.create('hanging-data')
      .configure({ ...serverOf(), name: 'hanging-data', shouldCreate: true, requestTimeoutMs: 100 })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', 'x');
    server.hang(true);
    try {
      for (const call of [
        () => bucket.put('b.txt', 'x'),
        () => bucket.read('a.txt'),
        () => bucket.list(),
        () => bucket.copy('a.txt', 'c.txt'),
        () => bucket.delete('a.txt'),
      ]) {
        expect(await testTool.rejectionOf(call())).toBeInstanceOf(BucketTimeoutError);
      }
    } finally {
      server.hang(false);
    }
    await bucket.delete('a.txt');
    await bucket.close();
  });
});

describe('[5.2] layout', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  it('[5.2.1] an object is at the hash path of its full key, its metadata at the key', async () => {
    const bucket = BucketSftp.create('layout')
      .configure({ ...serverOf(), name: 'layout', prefix: 'tenants/acme', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('docs/a.txt', 'hello', { contentType: 'text/plain' });
    const hash = createHash('sha1').update('tenants/acme/docs/a.txt').digest('hex');
    const root = join(server.folder, ROOT);
    const metaPath = join(root, '.leyyo-meta', 'layout', 'tenants', 'acme', 'docs', 'a.txt.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    expect(meta).toMatchObject({ key: 'tenants/acme/docs/a.txt', hash, size: 5 });
    // One data file per write: the hash of the key and a UUID.
    expect(meta['file']).toMatch(new RegExp(`^${hash}-[0-9a-f-]{36}$`));
    const path = join(root, 'layout', hash.slice(0, 3), hash.slice(3, 6), String(meta['file']));
    expect(await readFile(path, 'utf8')).toBe('hello');
    expect(await readdir(join(root, '.leyyo-tmp'))).toEqual([]);
    await bucket.delete('docs/a.txt');
    expect(await stat(path).catch(() => undefined)).toBeUndefined();
    expect(await stat(metaPath).catch(() => undefined)).toBeUndefined();
    await bucket.close();
  });

  it('[5.2.2] without posix-rename an object is replaced; canOverwrite: false refuses', async () => {
    const bucket = BucketSftp.create('replace')
      .configure({ ...serverOf(), name: 'replace', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('a', 'one');
    await bucket.put('a', 'two');
    expect(new TextDecoder().decode(await bucket.read('a'))).toBe('two');
    const refused = await testTool.rejectionOf(bucket.put('a', 'three', { canOverwrite: false }));
    expect(refused).toBeInstanceOf(BucketConflictError);
    await bucket.copy('a', 'b');
    expect(
      await testTool.rejectionOf(bucket.copy('a', 'b', { canOverwrite: false })),
    ).toBeInstanceOf(BucketConflictError);
    expect(new TextDecoder().decode(await bucket.read('b'))).toBe('two');
    await bucket.deleteMany(['a', 'b']);
    await bucket.close();
  });
});

describe('[5.3] config', () => {
  beforeEach(() => {
    clearKeys();
  });

  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[5.3.1] the main bucket reads BUCKET_SFTP_*, another name its own keys', () => {
    vi.stubEnv('BUCKET_SFTP_HOST', 'one');
    vi.stubEnv('BUCKET_SFTP_USER', 'ada');
    vi.stubEnv('BUCKET_SFTP_PASSWORD', 'secret');
    vi.stubEnv('BUCKET_SFTP_ROOT', 'data');
    vi.stubEnv('BUCKET_SFTP_NAME', 'files');
    vi.stubEnv('BUCKET_SFTP_LINK_BASE_URL', 'https://files.example.com/files');
    vi.stubEnv('BUCKET_SFTP_LINK_SECRET', secret);
    vi.stubEnv('BUCKET_SFTP_REPORTS_HOST', 'two');
    vi.stubEnv('BUCKET_SFTP_REPORTS_PORT', '2222');
    vi.stubEnv('BUCKET_SFTP_REPORTS_USER', 'bob');
    vi.stubEnv('BUCKET_SFTP_REPORTS_PRIVATE_KEY', 'key');
    vi.stubEnv('BUCKET_SFTP_REPORTS_ROOT', '/srv/reports');
    vi.stubEnv('BUCKET_SFTP_REPORTS_NAME', 'reports');
    vi.stubEnv('BUCKET_SFTP_REPORTS_PREFIX', 'tenants/acme');
    vi.stubEnv('BUCKET_SFTP_REPORTS_REQUEST_TIMEOUT_MS', '3000');
    const files = BucketSftp.create().configure(BUCKET_SFTP_CONFIG).attach();
    const reports = BucketSftp.create('reports').configure(BucketSftpConfig).attach();
    config.load({ sources: [envSource()] });
    expect(files.$leyyo.options()).toMatchObject({
      host: 'one',
      port: 22,
      user: 'ada',
      password: 'secret',
      root: 'data',
      name: 'files',
      link: { baseUrl: 'https://files.example.com/files', secret },
    });
    expect(files.hasLinks).toBe(true);
    expect(reports.$leyyo.options()).toMatchObject({
      host: 'two',
      port: 2222,
      user: 'bob',
      privateKey: 'key',
      root: '/srv/reports',
      name: 'reports',
      requestTimeoutMs: 3000,
    });
    expect(reports.prefix).toBe('tenants/acme');
    expect(reports.hasLinks).toBe(false);
  });

  it('[5.3.2] a key that is not set falls back to LEGACY_SFTP_*, its own key wins', () => {
    vi.stubEnv('LEGACY_SFTP_HOST', 'legacy-host');
    vi.stubEnv('LEGACY_SFTP_PORT', '2222');
    vi.stubEnv('LEGACY_SFTP_USER', 'legacy-user');
    vi.stubEnv('LEGACY_SFTP_HOST_FINGERPRINT', 'SHA256:abc');
    vi.stubEnv('LEGACY_SFTP_ROOT', 'legacy-root');
    vi.stubEnv('LEGACY_SFTP_TIMEOUT_MS', '1000');
    vi.stubEnv('BUCKET_SFTP_USER', 'own-user');
    vi.stubEnv('BUCKET_SFTP_NAME', 'files');
    const bucket = BucketSftp.create().configure(BUCKET_SFTP_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(bucket.$leyyo.options()).toMatchObject({
      host: 'legacy-host',
      port: 2222,
      user: 'own-user',
      hostFingerprint: 'SHA256:abc',
      root: 'legacy-root',
      timeoutMs: 1000,
      name: 'files',
    });
  });

  it('[5.3.3] secrets never fall back', () => {
    vi.stubEnv('LEGACY_SFTP_HOST', 'legacy-host');
    vi.stubEnv('LEGACY_SFTP_USER', 'legacy-user');
    vi.stubEnv('LEGACY_SFTP_ROOT', 'legacy-root');
    vi.stubEnv('LEGACY_SFTP_PASSWORD', 'legacy-password');
    vi.stubEnv('LEGACY_SFTP_PRIVATE_KEY', 'legacy-key');
    vi.stubEnv('LEGACY_SFTP_PASSPHRASE', 'legacy-passphrase');
    vi.stubEnv('LEGACY_SFTP_LINK_SECRET', secret);
    vi.stubEnv('BUCKET_SFTP_NAME', 'files');
    const bucket = BucketSftp.create().configure(BUCKET_SFTP_CONFIG).attach();
    config.load({ sources: [envSource()] });
    const options = bucket.$leyyo.options();
    expect(options.host).toBe('legacy-host');
    expect(options.password).toBeUndefined();
    expect(options.privateKey).toBeUndefined();
    expect(options.passphrase).toBeUndefined();
    expect(options.link?.secret).toBeUndefined();
  });

  it('[5.3.4] a named bucket does not fall back', () => {
    vi.stubEnv('LEGACY_SFTP_HOST', 'legacy-host');
    vi.stubEnv('LEGACY_SFTP_USER', 'legacy-user');
    vi.stubEnv('LEGACY_SFTP_ROOT', 'legacy-root');
    vi.stubEnv('BUCKET_SFTP_REPORTS_NAME', 'reports');
    const reports = BucketSftp.create('reports').configure(BUCKET_SFTP_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(() => reports.$leyyo.options()).toThrow();
  });

  it('[5.3.5] the root is required', () => {
    vi.stubEnv('BUCKET_SFTP_HOST', 'one');
    vi.stubEnv('BUCKET_SFTP_USER', 'ada');
    vi.stubEnv('BUCKET_SFTP_NAME', 'files');
    const bucket = BucketSftp.create().configure(BUCKET_SFTP_CONFIG).attach();
    config.load({ sources: [envSource()] });
    let error: unknown;
    try {
      bucket.$leyyo.options();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigLoadError);
    const messages = (error as ConfigLoadError).items.map((i) => i.message).join('\n');
    expect(messages).toContain('BUCKET_SFTP_ROOT');
    expect(messages).not.toContain('BUCKET_SFTP_NAME');
  });
});

describe('[5.4] sharing (dsr.5.5)', () => {
  afterEach(() => {
    buckets.$testReset();
    legacies.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[5.4.1] an attached SFTP connection with the same parameters is shared', async () => {
    const root = LegacySftp.create('files').configure(serverOf()).attach();
    const bucket = BucketSftp.create('shared')
      .configure({ ...serverOf(), name: 'shared', shouldCreate: true, requestTimeoutMs: 5000 })
      .attach();
    // The bucket's host may start first: the shared connection is opened by the bucket then.
    await bucket.connect();
    expect(bucket.sftp).toBe(root);
    expect(root.isConnected).toBe(true);
    await bucket.put('a', 'shared');
    await bucket.close();
    // The shared connection stays its own host's.
    expect(root.isConnected).toBe(true);
    const hash = hashOf('a');
    const meta = JSON.parse(
      new TextDecoder().decode(await root.read('.leyyo-meta/shared/a.json')),
    ) as { file: string };
    const path = `shared/${hash.slice(0, 3)}/${hash.slice(3, 6)}/${meta.file}`;
    expect(new TextDecoder().decode(await root.read(path))).toBe('shared');
    await root.close();
  });

  it('[5.4.2] other parameters or another .native(...) open a connection of its own', async () => {
    const other = LegacySftp.create('other')
      .configure({ ...serverOf(), password: 'another' })
      .attach();
    const native = LegacySftp.create('native')
      .configure(serverOf())
      .native({ keepaliveInterval: 1000 })
      .attach();
    const bucket = BucketSftp.create('own')
      .configure({ ...serverOf(), name: 'own', shouldCreate: true })
      .attach();
    await bucket.connect();
    const own = bucket.sftp;
    expect(own).not.toBe(other);
    expect(own).not.toBe(native);
    expect(legacies.list()).not.toContain(own);
    await bucket.close();
    expect(own.isConnected).toBe(false);
    expect(other.isConnected).toBe(false);
  });

  it('[5.4.3] several matching connections stop the start', async () => {
    LegacySftp.create('one').configure(serverOf()).attach();
    LegacySftp.create('two').configure(serverOf()).attach();
    const bucket = BucketSftp.create('ambiguous')
      .configure({ ...serverOf(), name: 'ambiguous', shouldCreate: true })
      .attach();
    const error = await testTool.rejectionOf(bucket.connect());
    expect(error).toBeInstanceOf(DeveloperError);
    expect(error).toMatchObject({
      code: 'leyyo.bucket.ambiguous-share',
      params: { connections: ['one', 'two'] },
    });
  });

  it('[5.4.4] one set of LEGACY_SFTP_* keys and BUCKET_SFTP_PASSWORD share the connection', async () => {
    clearKeys();
    vi.stubEnv('LEGACY_SFTP_HOST', '127.0.0.1');
    vi.stubEnv('LEGACY_SFTP_PORT', String(server.port));
    vi.stubEnv('LEGACY_SFTP_USER', FAKE_USER);
    vi.stubEnv('LEGACY_SFTP_PASSWORD', FAKE_PASSWORD);
    vi.stubEnv('LEGACY_SFTP_HOST_FINGERPRINT', server.fingerprint);
    vi.stubEnv('LEGACY_SFTP_ROOT', ROOT);
    vi.stubEnv('BUCKET_SFTP_PASSWORD', FAKE_PASSWORD);
    vi.stubEnv('BUCKET_SFTP_NAME', 'keys');
    vi.stubEnv('BUCKET_SFTP_SHOULD_CREATE', 'true');
    const root = LegacySftp.create().configure(LEGACY_SFTP_CONFIG).attach();
    const bucket = BucketSftp.create().configure(BUCKET_SFTP_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await root.connect();
    await bucket.connect();
    expect(bucket.sftp).toBe(root);
    await bucket.close();
    await root.close();
  });
});

describe('[5.5] connection', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  it('[5.5.1] works again after a drop', async () => {
    const bucket = BucketSftp.create('drop')
      .configure({ ...serverOf(), name: 'drop', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('d', 'd');
    server.drop();
    await vi.waitFor(async () => {
      expect(new TextDecoder().decode(await bucket.read('d'))).toBe('d');
    });
    await bucket.delete('d');
    await bucket.close();
  });

  it('[5.5.2] a closed connection is BucketUnavailableError, a wrong password the credentials', async () => {
    const bucket = BucketSftp.create('closed')
      .configure({ ...serverOf(), name: 'closed', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.sftp.close();
    expect(await testTool.rejectionOf(bucket.exists('a'))).toBeInstanceOf(BucketUnavailableError);
    await bucket.close();
    const wrong = BucketSftp.create('wrong')
      .configure({ ...serverOf(), password: 'wrong', name: 'wrong' })
      .attach();
    expect(await testTool.rejectionOf(wrong.connect())).toBeInstanceOf(BucketAuthenticationError);
  });

  it('[5.5.3] maps the SFTP status codes', () => {
    const bucket = BucketSftp.create('errors')
      .configure({ ...serverOf(), name: 'errors' })
      .attach();
    const status = (code: number): Error => Object.assign(new Error('status'), { code });
    const cases: [Error, unknown][] = [
      [status(2), BucketObjectNotFoundError],
      [status(3), BucketAuthenticationError],
      [status(4), BucketStorageError],
      [status(6), BucketUnavailableError],
      [status(7), BucketUnavailableError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
    ];
    for (const [error, cls] of cases) {
      expect(bucket.mapError(error), String((error as { code?: unknown }).code)).toBeInstanceOf(
        cls,
      );
    }
  });

  it('[5.5.4] sftp exists only while the bucket is open', () => {
    const bucket = BucketSftp.create('unopened')
      .configure({ ...serverOf(), name: 'unopened' })
      .attach();
    expect(() => bucket.sftp).toThrow(DeveloperError);
  });
});

describe('[5.6] hooks', () => {
  afterEach(() => {
    buckets.$testReset();
    legacies.$testReset();
  });

  it('[5.6.1] a shared connection is named in sharedWith, the password goes out as a digest', async () => {
    const key = { id: 'k1', secret: 'hook-key' };
    const opened: SourceOpened[] = [];
    buckets.hook({ opened: (e) => void opened.push(e) }, { digestKey: key });
    const root = LegacySftp.create('files').configure(serverOf()).attach();
    const shared = BucketSftp.create('shared')
      .configure({ ...serverOf(), name: 'shared', shouldCreate: true })
      .attach();
    const own = BucketSftp.create('own')
      .configure({ ...serverOf(), name: 'own', shouldCreate: true })
      .native({ keepaliveInterval: 1000 })
      .attach();
    await shared.connect();
    await own.connect();
    await own.close();
    await shared.close();
    await root.close();
    await testTool.settle(0);
    expect(opened[0]).toMatchObject({
      area: 'bucket',
      tech: 'sftp',
      name: 'shared',
      given: 'options',
      sharedWith: { area: 'legacy', name: 'files' },
    });
    expect(opened[0]?.fields['password']).toEqual(sourceHookTool.digest(FAKE_PASSWORD, key));
    expect(opened[1]).toMatchObject({ name: 'own', hasNative: true });
    expect(opened[1]?.sharedWith).toBeUndefined();
    expect(JSON.stringify(opened)).not.toContain(`"${FAKE_PASSWORD}"`);
  });
});

/** The SHA-1 hex of a full key. */
function hashOf(key: string): string {
  return createHash('sha1').update(key).digest('hex');
}

describe('[5.7] sealed fields', () => {
  it('[5.7.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketSftpConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(expect.arrayContaining(['name', 'prefix', 'root', 'shouldCreate']));
    expect(sealed.filter((f) => ['linkTtlSeconds', 'requestTimeoutMs'].includes(f ?? ''))).toEqual(
      [],
    );
  });
});

describe('[5.8] sweep', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  it('[5.8.1] connect sweeps temporary files older than maxAgeMs over SFTP and keeps newer ones', async () => {
    const temporary = join(server.folder, ROOT, '.leyyo-tmp');
    await mkdir(temporary, { recursive: true });
    await writeFile(join(temporary, 'stale-upload'), 'half');
    await writeFile(join(temporary, 'fresh-upload'), 'half');
    const old = new Date(Date.now() - 2 * 86_400_000);
    await utimes(join(temporary, 'stale-upload'), old, old);
    const bucket = BucketSftp.create('sweep')
      .configure({ ...serverOf(), name: 'sweep', shouldCreate: true, sweep: { intervalMs: 0 } })
      .attach();
    await bucket.connect();
    // The sweep of connect runs in the background.
    for (let index = 0; index < 50 && (await readdir(temporary)).length > 1; index++) {
      await testTool.settle(20);
    }
    expect(await readdir(temporary)).toEqual(['fresh-upload']);
    expect(await bucket.sweep()).toEqual({
      temporaryFiles: 0,
      intents: 0,
      dataFiles: 0,
      hasMore: false,
    });
    await bucket.close();
  });
});
