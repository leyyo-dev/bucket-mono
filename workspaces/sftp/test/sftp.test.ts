import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, renameSync, statSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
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
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketReportedError,
  buckets,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import { bucketSuite, type BucketSuiteFetch } from '@leyyo/bucket-testing';
import { BucketFs, type BucketFsFiles } from '@leyyo/bucket-fs';
import { legacies } from '@leyyo/legacy';
import { LEGACY_SFTP_CONFIG, LegacySftp, type LegacySftpOptions } from '@leyyo/legacy-sftp';
import {
  BUCKET_SFTP_CONFIG,
  BucketSftp,
  BucketSftpConfig,
  type BucketSftpOptions,
} from '@leyyo/bucket-sftp';
import { FAKE_PASSWORD, FAKE_USER, startFakeSshServer, type FakeSshServer } from './server.ts';
import { vitestKit } from '@leyyo/test/vitest';

// The fake server of the tests runs the shared suite always. The server suite runs when
// BUCKET_SFTP_HOST is set (the ly-openssh container: 127.0.0.1, port 32222, user leyyo, root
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
    // The body's size stands for the request's Content-Length.
    const checked = bucket.checkLink(
      url,
      init.method === 'GET' ? 'get' : 'put',
      init.body?.byteLength,
    );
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

describe.skipIf(host === undefined)('SFTP server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/bucket-sftp',
    target: 'OpenSSH server (lscr.io/linuxserver/openssh-server:latest)',
    kind: 'container',
  });
  suiteOver(
    3,
    () => ({
      host: host ?? '127.0.0.1',
      port: Number(env['port'] ?? '22'),
      user: env['user'] ?? 'leyyo',
      password: env['password'],
      hostFingerprint: env['hostFingerprint'],
      root: env['root'] ?? 'leyyo-bucket',
      name: env['name'] ?? 'suite',
    }),
    'https://files.example.com/server',
  );
});

describe.skipIf(!isFallback)('SFTP server through LEGACY_SFTP_*', () => {
  vitestKit.useRealRun({
    package: '@leyyo/bucket-sftp',
    target: 'OpenSSH server (lscr.io/linuxserver/openssh-server:latest)',
    kind: 'container',
  });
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

describe('root', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t200] a missing root fails the start and is never created', async () => {
    const bucket = BucketSftp.create('missing')
      .configure({ ...serverOf('not-there'), name: 'files', shouldCreate: true })
      .attach();
    assert.ok((await testTool.rejectionOf(bucket.connect())) instanceof BucketNotFoundError);
    assert.equal(await stat(join(server.folder, 'not-there')).catch(() => undefined), undefined);
  });

  test('[bucket-t201] a root that is a file fails the start', async () => {
    const bucket = BucketSftp.create('file-root')
      .configure({ ...serverOf('a-file'), name: 'files', shouldCreate: true })
      .attach();
    assert.ok((await testTool.rejectionOf(bucket.connect())) instanceof BucketNotFoundError);
  });

  test('[bucket-t202] a root that is not writable fails the start', async () => {
    const locked = join(server.folder, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o555);
    try {
      const bucket = BucketSftp.create('locked')
        .configure({ ...serverOf('locked'), name: 'files', shouldCreate: true })
        .attach();
      assert.ok(
        (await testTool.rejectionOf(bucket.connect())) instanceof BucketAuthenticationError,
      );
    } finally {
      await chmod(locked, 0o755);
    }
  });

  test('[bucket-t203] without shouldCreate a missing bucket folder fails the start', async () => {
    const bucket = BucketSftp.create('no-bucket')
      .configure({ ...serverOf(), name: 'nothing' })
      .attach();
    assert.ok((await testTool.rejectionOf(bucket.connect())) instanceof BucketNotFoundError);
    assert.equal(
      await stat(join(server.folder, ROOT, 'nothing')).catch(() => undefined),
      undefined,
    );
  });

  test('[bucket-t204] the checks leave only .leyyo-tmp and the bucket folders in the root', async () => {
    await mkdir(join(server.folder, 'own'));
    const bucket = BucketSftp.create('own')
      .configure({ ...serverOf('own'), name: 'files', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.ping();
    const folder = join(server.folder, 'own');
    testMatch.same((await readdir(folder)).sort(), ['.leyyo-meta', '.leyyo-tmp', 'files']);
    testMatch.same(await readdir(join(folder, '.leyyo-tmp')), []);
    await bucket.close();
  });

  test('[bucket-t205] ping checks the root again: it takes a file and exists', async () => {
    const folder = join(server.folder, 'gone');
    await mkdir(folder);
    const bucket = BucketSftp.create('gone')
      .configure({ ...serverOf('gone'), name: 'files', shouldCreate: true })
      .attach();
    await bucket.connect();
    await chmod(join(folder, '.leyyo-tmp'), 0o555);
    try {
      assert.ok((await testTool.rejectionOf(bucket.ping())) instanceof BucketAuthenticationError);
    } finally {
      await chmod(join(folder, '.leyyo-tmp'), 0o755);
    }
    await bucket.ping();
    await rm(folder, { recursive: true });
    assert.ok((await testTool.rejectionOf(bucket.ping())) instanceof BucketNotFoundError);
    assert.equal(await stat(folder).catch(() => undefined), undefined);
    await bucket.close();
  });

  test('[bucket-t206] ping and requests fail within requestTimeoutMs when the server hangs', async () => {
    const bucket = BucketSftp.create('hanging')
      .configure({ ...serverOf(), name: 'hanging', shouldCreate: true, requestTimeoutMs: 100 })
      .attach();
    await bucket.connect();
    server.hang(true);
    try {
      assert.ok((await testTool.rejectionOf(bucket.ping())) instanceof BucketTimeoutError);
      assert.ok((await testTool.rejectionOf(bucket.exists('a'))) instanceof BucketTimeoutError);
    } finally {
      server.hang(false);
    }
    await bucket.close();
  });

  test('[bucket-t325] a file whose close, or a part whose write, the server never answers fails within requestTimeoutMs', async () => {
    const bucket = BucketSftp.create('hanging-close')
      .configure({
        ...serverOf(),
        name: 'hanging-close',
        shouldCreate: true,
        requestTimeoutMs: 200,
      })
      .attach();
    await bucket.connect();
    const temporary = join(server.folder, ROOT, '.leyyo-tmp');
    const native = bucket.native as { files: Pick<BucketFsFiles, 'createWriteStream'> };
    const opened = native.files.createWriteStream.bind(native.files);
    // The close: the bytes are written and answered, only the close of the file is left.
    const output = opened(bucket.native.files.join(bucket.native.temporary, 'hanging-close'));
    await once(output, 'ready');
    await new Promise<void>((resolve, reject) => {
      output.write(Buffer.from('every byte'), (e) => {
        if (e === undefined || e === null) {
          resolve();
        } else {
          reject(e);
        }
      });
    });
    server.hang(true);
    try {
      const started = Date.now();
      const error = await testTool.rejectionOf(finished(output.end()));
      assert.ok(error instanceof BucketReportedError, String(error));
      assert.equal(error.kind, BucketTimeoutError);
      assert.ok(Date.now() - started < 2000);
    } finally {
      server.hang(false);
    }
    // A part: the file opens, its first write gets no answer.
    const upload = await bucket.startMultipart('parts.bin');
    native.files.createWriteStream = (path) => {
      const part = opened(path);
      part.once('ready', () => {
        server.hang(true);
      });
      return part;
    };
    try {
      const started = Date.now();
      const error = await testTool.rejectionOf(
        bucket.putPart(upload, 1, new Uint8Array([1, 2, 3])),
      );
      assert.ok(error instanceof BucketTimeoutError, String(error));
      assert.ok(Date.now() - started < 2000);
    } finally {
      server.hang(false);
      native.files.createWriteStream = opened;
    }
    await bucket.abortMultipart(upload);
    // The hung server answered no removal either: the temporary files are the sweep's.
    for (const name of await readdir(temporary)) {
      await rm(join(temporary, name), { recursive: true, force: true });
    }
    await bucket.close();
  });

  test('[bucket-t207] requireMount does not apply', async () => {
    const options = { ...serverOf(), name: 'mount', shouldCreate: true, requireMount: true };
    const bucket = BucketSftp.create('mount').configure(options).attach();
    await bucket.connect();
    await bucket.ping();
    assert.ok(bucket instanceof BucketFs);
    await bucket.close();
  });

  test('[bucket-t208] put, get, list, copy and delete fail within requestTimeoutMs when the server hangs', async () => {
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
        assert.ok((await testTool.rejectionOf(call())) instanceof BucketTimeoutError);
      }
    } finally {
      server.hang(false);
    }
    await bucket.delete('a.txt');
    await bucket.close();
  });

  test('[bucket-t209] a file that does not open in time and a copy that stalls fail with BucketTimeoutError', async () => {
    const bucket = BucketSftp.create('stalling-copy')
      .configure({
        ...serverOf(),
        name: 'stalling-copy',
        shouldCreate: true,
        requestTimeoutMs: 100,
      })
      .attach();
    await bucket.connect();
    await bucket.put('a.txt', 'abc');
    // The files of the bucket, with a read that opens, sends a byte and then nothing more.
    const files = (
      bucket as unknown as { openedFiles(native: unknown): BucketFsFiles }
    ).openedFiles(bucket.native);
    const kindOf = (e: unknown): unknown =>
      e instanceof BucketReportedError ? e.kind : (e as Error | undefined)?.name;
    server.hang(true);
    try {
      const opening = files.createReadStream(`${ROOT}/a-missing-file`);
      const error = await new Promise<unknown>((resolve) => opening.once('error', resolve));
      assert.equal(kindOf(error), BucketTimeoutError);
    } finally {
      server.hang(false);
    }
    const stalled = Object.assign(Object.create(files) as BucketFsFiles, {
      createReadStream: (): Readable => {
        const stream = new Readable({ read: () => undefined });
        stream.push(Buffer.from('x'));
        return stream;
      },
    });
    const startedAt = Date.now();
    const copy = await testTool.rejectionOf(
      stalled.copyFile(`${ROOT}/a-file`, `${ROOT}/.leyyo-tmp/stalled-copy`),
    );
    assert.equal(kindOf(copy), BucketTimeoutError);
    assert.ok(Date.now() - startedAt < 2000);
    await rm(join(server.folder, ROOT, '.leyyo-tmp', 'stalled-copy'), { force: true });
    await bucket.delete('a.txt');
    await bucket.close();
  });
});

describe('layout', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t210] an object is at the hash path of its full key, its metadata at the key', async () => {
    const bucket = BucketSftp.create('layout')
      .configure({ ...serverOf(), name: 'layout', prefix: 'tenants/acme', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('docs/a.txt', 'hello', { contentType: 'text/plain' });
    const hash = createHash('sha1').update('tenants/acme/docs/a.txt').digest('hex');
    const root = join(server.folder, ROOT);
    const metaPath = join(root, '.leyyo-meta', 'layout', 'tenants', 'acme', 'docs', 'a.txt.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    testMatch.like(meta, { key: 'tenants/acme/docs/a.txt', hash, size: 5 });
    // One data file per write: the hash of the key and a UUID.
    assert.match(String(meta['file']), new RegExp(`^${hash}-[0-9a-f-]{36}$`));
    const path = join(root, 'layout', hash.slice(0, 3), hash.slice(3, 6), String(meta['file']));
    assert.equal(await readFile(path, 'utf8'), 'hello');
    testMatch.same(await readdir(join(root, '.leyyo-tmp')), []);
    await bucket.delete('docs/a.txt');
    assert.equal(await stat(path).catch(() => undefined), undefined);
    assert.equal(await stat(metaPath).catch(() => undefined), undefined);
    await bucket.close();
  });

  test('[bucket-t211] without posix-rename an object is replaced; canOverwrite: false refuses', async () => {
    const bucket = BucketSftp.create('replace')
      .configure({ ...serverOf(), name: 'replace', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('a', 'one');
    await bucket.put('a', 'two');
    assert.equal(new TextDecoder().decode(await bucket.read('a')), 'two');
    const refused = await testTool.rejectionOf(bucket.put('a', 'three', { canOverwrite: false }));
    assert.ok(refused instanceof BucketConflictError);
    await bucket.copy('a', 'b');
    assert.ok(
      (await testTool.rejectionOf(bucket.copy('a', 'b', { canOverwrite: false }))) instanceof
        BucketConflictError,
    );
    assert.equal(new TextDecoder().decode(await bucket.read('b')), 'two');
    await bucket.deleteMany(['a', 'b']);
    await bucket.close();
  });
});

describe('config', () => {
  beforeEach(() => {
    clearKeys();
  });

  afterEach(() => {
    buckets.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[bucket-t212] the main bucket reads BUCKET_SFTP_*, another name its own keys', () => {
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
    testMatch.like(files.$leyyo.options(), {
      host: 'one',
      port: 22,
      user: 'ada',
      password: 'secret',
      root: 'data',
      name: 'files',
      link: { baseUrl: 'https://files.example.com/files', secret },
    });
    assert.equal(files.hasLinks, true);
    testMatch.like(reports.$leyyo.options(), {
      host: 'two',
      port: 2222,
      user: 'bob',
      privateKey: 'key',
      root: '/srv/reports',
      name: 'reports',
      requestTimeoutMs: 3000,
    });
    assert.equal(reports.prefix, 'tenants/acme');
    assert.equal(reports.hasLinks, false);
  });

  test('[bucket-t213] a key that is not set falls back to LEGACY_SFTP_*, its own key wins', () => {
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
    testMatch.like(bucket.$leyyo.options(), {
      host: 'legacy-host',
      port: 2222,
      user: 'own-user',
      hostFingerprint: 'SHA256:abc',
      root: 'legacy-root',
      timeoutMs: 1000,
      name: 'files',
    });
  });

  test('[bucket-t214] secrets never fall back', () => {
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
    assert.equal(options.host, 'legacy-host');
    assert.equal(options.password, undefined);
    assert.equal(options.privateKey, undefined);
    assert.equal(options.passphrase, undefined);
    assert.equal(options.link?.secret, undefined);
  });

  test('[bucket-t215] a named bucket does not fall back', () => {
    vi.stubEnv('LEGACY_SFTP_HOST', 'legacy-host');
    vi.stubEnv('LEGACY_SFTP_USER', 'legacy-user');
    vi.stubEnv('LEGACY_SFTP_ROOT', 'legacy-root');
    vi.stubEnv('BUCKET_SFTP_REPORTS_NAME', 'reports');
    const reports = BucketSftp.create('reports').configure(BUCKET_SFTP_CONFIG).attach();
    config.load({ sources: [envSource()] });
    assert.throws(() => reports.$leyyo.options());
  });

  test('[bucket-t216] the root is required', () => {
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
    assert.ok(error instanceof ConfigLoadError);
    const messages = error.items.map((i) => i.message).join('\n');
    assert.ok(messages.includes('BUCKET_SFTP_ROOT'));
    assert.ok(!messages.includes('BUCKET_SFTP_NAME'));
  });
});

describe('sharing (dsr.5.5)', () => {
  afterEach(() => {
    buckets.$testReset();
    legacies.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[bucket-t217] an attached SFTP connection with the same parameters is shared', async () => {
    const root = LegacySftp.create('files').configure(serverOf()).attach();
    const bucket = BucketSftp.create('shared')
      .configure({ ...serverOf(), name: 'shared', shouldCreate: true, requestTimeoutMs: 5000 })
      .attach();
    // The bucket's host may start first: the shared connection is opened by the bucket then.
    await bucket.connect();
    assert.equal(bucket.sftp, root);
    assert.equal(root.isConnected, true);
    await bucket.put('a', 'shared');
    await bucket.close();
    // The shared connection stays its own host's.
    assert.equal(root.isConnected, true);
    const hash = hashOf('a');
    const meta = JSON.parse(
      new TextDecoder().decode(await root.read('.leyyo-meta/shared/a.json')),
    ) as { file: string };
    const path = `shared/${hash.slice(0, 3)}/${hash.slice(3, 6)}/${meta.file}`;
    assert.equal(new TextDecoder().decode(await root.read(path)), 'shared');
    await root.close();
  });

  test('[bucket-t218] other parameters or another .native(...) open a connection of its own', async () => {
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
    assert.notEqual(own, other);
    assert.notEqual(own, native);
    assert.ok(!legacies.list().includes(own));
    await bucket.close();
    assert.equal(own.isConnected, false);
    assert.equal(other.isConnected, false);
  });

  test('[bucket-t219] several matching connections stop the start', async () => {
    LegacySftp.create('one').configure(serverOf()).attach();
    LegacySftp.create('two').configure(serverOf()).attach();
    const bucket = BucketSftp.create('ambiguous')
      .configure({ ...serverOf(), name: 'ambiguous', shouldCreate: true })
      .attach();
    const error = await testTool.rejectionOf(bucket.connect());
    assert.ok(error instanceof DeveloperError);
    testMatch.like(error, {
      code: 'leyyo.bucket.ambiguous-share',
      params: { connections: ['one', 'two'] },
    });
  });

  test('[bucket-t220] one set of LEGACY_SFTP_* keys and BUCKET_SFTP_PASSWORD share the connection', async () => {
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
    assert.equal(bucket.sftp, root);
    await bucket.close();
    await root.close();
  });
});

describe('connection', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t221] works again after a drop', async () => {
    const bucket = BucketSftp.create('drop')
      .configure({ ...serverOf(), name: 'drop', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.put('d', 'd');
    server.drop();
    await vi.waitFor(async () => {
      assert.equal(new TextDecoder().decode(await bucket.read('d')), 'd');
    });
    await bucket.delete('d');
    await bucket.close();
  });

  test('[bucket-t222] a closed connection is BucketUnavailableError, a wrong password the credentials', async () => {
    const bucket = BucketSftp.create('closed')
      .configure({ ...serverOf(), name: 'closed', shouldCreate: true })
      .attach();
    await bucket.connect();
    await bucket.sftp.close();
    assert.ok((await testTool.rejectionOf(bucket.exists('a'))) instanceof BucketUnavailableError);
    await bucket.close();
    const wrong = BucketSftp.create('wrong')
      .configure({ ...serverOf(), password: 'wrong', name: 'wrong' })
      .attach();
    assert.ok((await testTool.rejectionOf(wrong.connect())) instanceof BucketAuthenticationError);
  });

  test('[bucket-t223] maps the SFTP status codes', () => {
    const bucket = BucketSftp.create('errors')
      .configure({ ...serverOf(), name: 'errors' })
      .attach();
    const status = (code: number): Error => Object.assign(new Error('status'), { code });
    const cases: [Error, abstract new (...args: never[]) => object][] = [
      [status(2), BucketObjectNotFoundError],
      [status(3), BucketAuthenticationError],
      [status(4), BucketStorageError],
      [status(6), BucketUnavailableError],
      [status(7), BucketUnavailableError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), BucketUnavailableError],
    ];
    for (const [error, cls] of cases) {
      assert.ok(bucket.mapError(error) instanceof cls, String((error as { code?: unknown }).code));
    }
  });

  test('[bucket-t224] sftp exists only while the bucket is open', () => {
    const bucket = BucketSftp.create('unopened')
      .configure({ ...serverOf(), name: 'unopened' })
      .attach();
    assert.throws(() => bucket.sftp, DeveloperError);
  });
});

describe('hooks', () => {
  afterEach(() => {
    buckets.$testReset();
    legacies.$testReset();
  });

  test('[bucket-t225] a shared connection is named in sharedWith, the password goes out as a digest', async () => {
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
    testMatch.like(opened[0], {
      area: 'bucket',
      tech: 'sftp',
      name: 'shared',
      given: 'options',
      sharedWith: { area: 'legacy', name: 'files' },
    });
    testMatch.same(opened[0]?.fields['password'], sourceHookTool.digest(FAKE_PASSWORD, key));
    testMatch.like(opened[1], { name: 'own', hasNative: true });
    assert.equal(opened[1]?.sharedWith, undefined);
    assert.ok(!JSON.stringify(opened).includes(`"${FAKE_PASSWORD}"`));
  });
});

/** The SHA-1 hex of a full key. */
function hashOf(key: string): string {
  return createHash('sha1').update(key).digest('hex');
}

describe('sealed fields', () => {
  test('[bucket-t226] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(BucketSftpConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, testMatch.someOf(['name', 'prefix', 'root', 'shouldCreate']));
    testMatch.same(
      sealed.filter((f) => ['linkTtlSeconds', 'requestTimeoutMs'].includes(f ?? '')),
      [],
    );
  });
});

describe('sweep', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t227] connect sweeps temporary files older than maxAgeMs over SFTP and keeps newer ones', async () => {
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
    // The sweep of connect runs in the background; it ends with the pass over the old layout.
    const marker = join(server.folder, ROOT, '.leyyo-meta', 'sweep', '.leyyo-layout');
    const isSwept = async (): Promise<boolean> =>
      (await readdir(temporary)).length === 1 &&
      (await stat(marker).catch(() => undefined)) !== undefined;
    for (let index = 0; index < 50 && !(await isSwept()); index++) {
      await testTool.settle(20);
    }
    testMatch.same(await readdir(temporary), ['fresh-upload']);
    testMatch.same(await bucket.sweep(), {
      temporaryFiles: 0,
      intents: 0,
      dataFiles: 0,
      migratedObjects: 0,
      hasMore: false,
    });
    await bucket.close();
  });
});

describe('a write in flight', () => {
  afterEach(() => {
    buckets.$testReset();
  });

  test('[bucket-t315] a reader sees the old object whole while a new one is written, never half a file', async () => {
    const bucket = BucketSftp.create('in-flight')
      .configure({ ...serverOf(), name: 'in-flight', shouldCreate: true })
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
    await testTool.until(() => isHalfWritten, { timeoutMs: 2000, intervalMs: 5 });
    await testTool.settle(50);
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'old body');
    testMatch.like(await bucket.stat('a.txt'), { size: 8, etag: old.etag });
    release();
    await writing;
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'new and longer body');
    await bucket.delete('a.txt');
    await bucket.close();
  });
});

describe('renames of a server without posix-rename', () => {
  afterEach(() => {
    server.replace(false);
    server.refuseRename(undefined);
    buckets.$testReset();
  });

  /** An open bucket of its own on the fake server. */
  async function opened(name: string): Promise<BucketSftp> {
    const bucket = BucketSftp.create(name)
      .configure({ ...serverOf(), name, shouldCreate: true })
      .attach();
    await bucket.connect();
    return bucket;
  }

  test('[bucket-t369] on a server whose rename replaces, canOverwrite: false still refuses an existing key, and says it is not atomic', async () => {
    server.replace(true);
    const bucket = await opened('replacing');
    assert.equal(bucket.isPutCreateAtomic, false);
    assert.equal(bucket.isCopyCreateAtomic, false);
    await bucket.put('a.txt', 'first', { canOverwrite: false });
    await assert.rejects(
      bucket.put('a.txt', 'second', { canOverwrite: false }),
      BucketConflictError,
    );
    await bucket.put('b.txt', 'other');
    await assert.rejects(
      bucket.copy('b.txt', 'a.txt', { canOverwrite: false }),
      BucketConflictError,
    );
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'first');
    await bucket.put('a.txt', 'third');
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'third');
    await bucket.close();

    server.replace(false);
    const refusing = await opened('refusing');
    assert.equal(refusing.isPutCreateAtomic, true);
    await refusing.close();
  });

  test('[bucket-t370] an overwrite whose move fails keeps the old object', async () => {
    const bucket = await opened('failing-move');
    await bucket.put('a.txt', 'old');
    // The new metadata cannot move into place; the old one may still go away and come back.
    server.refuseRename((from, to) => to.includes('.leyyo-meta') && !from.endsWith('-old'));
    await assert.rejects(bucket.put('a.txt', 'new'));
    server.refuseRename(undefined);
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'old');
    await bucket.put('a.txt', 'new');
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'new');
    const left = await readdir(join(server.folder, ROOT, '.leyyo-tmp'));
    assert.equal(
      left.some((f) => f.endsWith('-old')),
      false,
    );
    await bucket.close();
  });

  /** The files of the root whose path has `part`. */
  async function filesWith(part: string): Promise<string[]> {
    const found = await readdir(join(server.folder, ROOT), { recursive: true });
    return found.filter((f) => f.includes(part));
  }

  /** Overwrites `key` over a connection that is lost between the two renames of the overwrite. */
  async function cutOff(name: string, key: string): Promise<void> {
    const bucket = BucketSftp.create(name)
      .configure({ ...serverOf(), name, shouldCreate: true, requestTimeoutMs: 400 })
      .attach();
    await bucket.connect();
    await bucket.put(key, 'old');
    server.refuseRename((_from, to) => {
      if (!to.includes('.leyyo-meta')) {
        return false;
      }
      server.hang(true);
      server.drop();
      return true;
    });
    await assert.rejects(bucket.put(key, 'new'));
    server.refuseRename(undefined);
    server.hang(false);
    assert.equal((await filesWith('.json-old')).length, 1);
    buckets.$testReset();
  }

  test('[bucket-t379] an overwrite cut off between its two renames keeps the old object: it is read at once and back in place after the sweep; a delete takes it for good', async () => {
    await cutOff('cut-off', 'a.txt');
    const open = async (): Promise<BucketSftp> => {
      const bucket = BucketSftp.create('cut-off')
        .configure({ ...serverOf(), name: 'cut-off', sweep: { maxAgeMs: 86_400_000 } })
        .attach();
      await bucket.connect();
      return bucket;
    };
    const reader = await open();
    assert.equal(new TextDecoder().decode(await reader.read('a.txt')), 'old');
    await assert.rejects(
      reader.put('a.txt', 'other', { canOverwrite: false }),
      BucketConflictError,
    );
    await reader.close();
    buckets.$testReset();
    // The sweep of another bucket on the root, which cannot know the file, leaves it.
    const stranger = BucketSftp.create('stranger')
      .configure({
        ...serverOf(),
        name: 'stranger',
        shouldCreate: true,
        sweep: { maxAgeMs: 1 },
      })
      .attach();
    await stranger.connect();
    await stranger.sweep();
    await stranger.close();
    assert.equal((await filesWith('.json-old')).length, 1);
    buckets.$testReset();
    // Long before `maxAgeMs`.
    const intents = join(server.folder, ROOT, '.leyyo-intents', 'cut-off');
    const before = new Date(Date.now() - 120_000);
    for (const name of await readdir(intents)) {
      await utimes(join(intents, name), before, before);
    }
    const bucket = await open();
    await bucket.sweep();
    testMatch.same(
      (await bucket.list()).items.map((i) => i.key),
      ['a.txt'],
    );
    assert.equal((await filesWith('.json-old')).length, 0);
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'old');
    await bucket.close();
    buckets.$testReset();

    await cutOff('cut-deleted', 'b.txt');
    const deleting = BucketSftp.create('cut-deleted')
      .configure({ ...serverOf(), name: 'cut-deleted', sweep: { maxAgeMs: 1 } })
      .attach();
    await deleting.connect();
    await deleting.delete('b.txt');
    await deleting.sweep();
    assert.equal(await deleting.exists('b.txt'), false);
    assert.equal((await filesWith('.json-old')).length, 0);
    await deleting.close();
  });

  test('[bucket-t380] a server that refuses the trial rename with another status opens, and an existing key is a conflict', async () => {
    // 11 is FILE_ALREADY_EXISTS of a later version of SFTP, 3 PERMISSION_DENIED.
    for (const status of [11, 3]) {
      server.refuseRename((_from, to) => to.endsWith('-to'), status);
      const bucket = await opened(`refused-${String(status)}`);
      assert.equal(bucket.isPutCreateAtomic, true);
      await bucket.close();
      buckets.$testReset();
    }
    // Moved, but told as refused: the files say that it replaces.
    server.refuseRename((from, to) => {
      if (to.endsWith('-to')) {
        renameSync(join(server.folder, from), join(server.folder, to));
        return true;
      }
      return false;
    });
    const lying = await opened('lying');
    assert.equal(lying.isPutCreateAtomic, false);
    await lying.close();
  });

  test('[bucket-t385] whatever status a server refuses an existing key with, a create-only write is a conflict', async () => {
    const bucket = await opened('any-status');
    await bucket.put('k', 'a');
    for (const status of [3, 4, 11]) {
      server.refuseRename((_from, to) => to.includes('.leyyo-meta'), status);
      await assert.rejects(bucket.put('k', 'b', { canOverwrite: false }), BucketConflictError);
    }
    // Refused though the key is free: the refusal stays what it is.
    server.refuseRename((_from, to) => to.includes('.leyyo-meta'), 3);
    await assert.rejects(
      bucket.put('free', 'b', { canOverwrite: false }),
      BucketAuthenticationError,
    );
    await bucket.close();
  });

  test('[bucket-t386] the intent of an overwrite is fresh when its renames begin, however long the upload took', async () => {
    const bucket = await opened('long-upload');
    await bucket.put('k', 'old');
    const release = Promise.withResolvers<undefined>();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('ne'));
        await release.promise;
        controller.enqueue(new TextEncoder().encode('w'));
        controller.close();
      },
    });
    const putting = bucket.put('k', body);
    const intents = join(server.folder, ROOT, '.leyyo-intents', 'long-upload');
    await vi.waitFor(async () => {
      assert.equal((await readdir(intents)).length, 1);
    });
    const before = new Date(Date.now() - 120_000);
    for (const name of await readdir(intents)) {
      await utimes(join(intents, name), before, before);
    }
    const ages: number[] = [];
    server.refuseRename((_from, to) => {
      if (to.endsWith('.json-old')) {
        ages.push(
          ...readdirSync(intents).map((n) => Date.now() - statSync(join(intents, n)).mtimeMs),
        );
      }
      return false;
    });
    release.resolve(undefined);
    await putting;
    assert.equal(ages.length, 1);
    assert.ok((ages[0] ?? Infinity) < 30_000);
    await bucket.close();
  });

  test('[bucket-t381] an open that ends after it was aborted leaves the newer one alone', async () => {
    const release = Promise.withResolvers<undefined>();
    const connect = vi
      .spyOn(LegacySftp.prototype, 'connect')
      .mockImplementationOnce(async function (this: LegacySftp) {
        await release.promise;
        connect.mockRestore();
        await this.connect();
      });
    const bucket = BucketSftp.create('late')
      .configure({ ...serverOf(), name: 'late', shouldCreate: true })
      .attach();
    const abort = new AbortController();
    const first = bucket.connect(abort.signal);
    await testTool.settle(5);
    abort.abort();
    await assert.rejects(first, BucketUnavailableError);
    await bucket.connect();
    const { sftp } = bucket;
    const logins = server.logins;
    release.resolve(undefined);
    await vi.waitFor(() => {
      assert.equal(server.logins, logins + 1);
    });
    await testTool.settle(200);
    // Not `equal`: its message would print both connections.
    assert.ok(bucket.sftp === sftp);
    await bucket.put('a.txt', 'x');
    assert.equal(new TextDecoder().decode(await bucket.read('a.txt')), 'x');
    await bucket.close();
  });
});
