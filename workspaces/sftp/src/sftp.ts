import { DeveloperError, type HookSet } from '@leyyo/core';
import {
  BucketSetup,
  type BucketErrorClass,
  type BucketSettings,
  type BucketHook,
} from '@leyyo/bucket';
import { BucketFs, type BucketFsFiles, type BucketFsNative } from '@leyyo/bucket-fs';
import { legacies } from '@leyyo/legacy';
import type { LegacySshNative } from '@leyyo/legacy-ssh';
import { LegacySftp, type LegacySftpOptions } from '@leyyo/legacy-sftp';
import { BucketSftpConfig, type BucketSftpOptions } from './config/sftp.config.ts';
import { BucketSftpFiles } from './files.ts';

/**
 * The setup of `BucketSftp`: `.configure(...)`, `.native(...)` with ssh2's `ConnectConfig` (the
 * keys the options set left out), `.attach()`.
 */
export class BucketSftpSetup extends BucketSetup<
  BucketSftp,
  BucketSftpOptions,
  BucketSftpOptions,
  LegacySshNative
> {}

/** The time of one request without `requestTimeoutMs`, the default of `BucketFs`. */
const DEFAULT_REQUEST_MS = 5000;

/**
 * `BucketFs` without its static side: `BucketSftp.create` gives a setup of other options (the
 * server's are required), which TypeScript would refuse as an override of `BucketFs.create`. The
 * class is `BucketFs` itself (`instanceof BucketFs` holds); only its type is narrowed.
 */
const BucketFsBase = BucketFs as unknown as abstract new (
  tech: string,
  name: string,
  settings: BucketSettings<BucketSftpOptions, BucketSftpOptions>,
  library?: unknown,
  hooks?: HookSet<BucketHook>,
) => BucketFs<BucketSftpOptions>;

/**
 * A folder of an SFTP server as a bucket, over a connection of `@leyyo/legacy-sftp`:
 * `BucketSftp.create().configure(BUCKET_SFTP_CONFIG).attach()` reads `BUCKET_SFTP_*` (falling back
 * to `LEGACY_SFTP_*`), `.configure({ host, user, password, root, name })` takes the options.
 *
 * The layout and the rules are those of `BucketFs`: an object at
 * `<root>/<bucket>/<h[0..3]>/<h[3..6]>/<h>` (`h` the SHA-1 hex of its full key), its metadata at
 * `<root>/.leyyo-meta/<bucket>/<key>.json`, every write into `<root>/.leyyo-tmp` and renamed into
 * place. The root is never created; it is checked at the start and on every `ping`.
 *
 * At bootstrap it shares an attached `LegacySftp` with the same connection parameters (its
 * options and `.native(...)`, `dsr.5.5`), or opens one of its own with the code of
 * `@leyyo/legacy-sftp`, outside the legacy pool; it closes only its own.
 */
export class BucketSftp extends BucketFsBase {
  /** The setup of an SFTP bucket. */
  static create(name?: string): BucketSftpSetup {
    return new BucketSftpSetup(
      name,
      (settings, n, library, hooks) => new BucketSftp(n, settings, library, hooks),
      BucketSftpConfig,
    );
  }

  /** Takes the name, the settings, what `.native(...)` gave and the own hooks. */
  protected constructor(
    name: string,
    settings: BucketSettings<BucketSftpOptions, BucketSftpOptions>,
    library: LegacySshNative | undefined,
    hooks: HookSet<BucketHook> | undefined,
  ) {
    super('sftp', name, settings, library, hooks);
  }

  /**
   * The SFTP connection the bucket runs on: an attached `LegacySftp` it shares, or its own.
   * @throws {DeveloperError} `leyyo.bucket.not-open` before `connect`.
   */
  get sftp(): LegacySftp {
    if (!this.isConnected) {
      throw new DeveloperError(
        'leyyo.bucket.not-open',
        'The SFTP connection exists once the bucket is open',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The bucket opens or shares its SFTP connection at bootstrap; before that there is none.',
          fix: `Read .sftp of the "${this.name}" bucket after bootstrap (in a method that runs after start, not in a constructor or a field initializer), or check .isConnected first.`,
        },
      );
    }
    return this._sftpOf(this.native).connection;
  }

  /**
   * The files over SFTP: shares an attached `LegacySftp` with the same connection parameters, or
   * builds one of its own, and connects it (nothing when it is open).
   * @throws {DeveloperError} `leyyo.bucket.ambiguous-share` when several attached connections
   * match.
   */
  protected override async openFiles(): Promise<BucketFsFiles> {
    const library = this.$leyyo.library as LegacySshNative | undefined;
    const setup = LegacySftp.create(this.name).configure(this._serverOf());
    const own = (library === undefined ? setup : setup.native(library)).$leyyo.build();
    const attached = legacies.list().filter((c): c is LegacySftp => c instanceof LegacySftp);
    const shared = this.shareOf(own, attached, 'legacy');
    const connection = shared ?? own;
    try {
      // A shared connection may not be open yet when this host starts first; opening it again is
      // nothing, and its own host closes it.
      await connection.connect();
    } catch (e) {
      throw BucketSftpFiles.fromConnection(e);
    }
    // Every request and the open of every stream (the copies' too) within the time of a request,
    // 5 seconds by default as in BucketFs; 0 is none.
    const ms = this.requestTimeoutOf(DEFAULT_REQUEST_MS);
    return new BucketSftpFiles(connection, shared === undefined, ms === 0 ? undefined : ms);
  }

  /** `false` on a server whose rename replaces an existing target (SFTPGo), found at the open. */
  override get isPutCreateAtomic(): boolean {
    return !this.isConnected || this._sftpOf(this.native).isRenameExclusive;
  }

  /**
   *
   */
  override get isCopyCreateAtomic(): boolean {
    return this.isPutCreateAtomic;
  }

  protected override async checkBucket(native: BucketFsNative): Promise<void> {
    await super.checkBucket(native);
    await this._sftpOf(native).probeRenames(native.temporary);
  }

  protected override async createBucket(native: BucketFsNative): Promise<void> {
    await super.createBucket(native);
    await this._sftpOf(native).probeRenames(native.temporary);
  }

  /**
   * The files of an open. Read from its client, never from a field: an open that was aborted may
   * end after a newer one.
   */
  private _sftpOf(native: BucketFsNative): BucketSftpFiles {
    return this.openedFiles(native) as BucketSftpFiles;
  }

  /** `requireMount` does not apply: SFTP tells no device. */
  protected override checkMount(): Promise<void> {
    return Promise.resolve();
  }

  protected override errorClassOf(e: unknown): BucketErrorClass | undefined {
    return BucketSftpFiles.classOf(e) ?? super.errorClassOf(e);
  }

  /** The connection parameters of the options: the fields of `LegacySftpOptions`. */
  private _serverOf(): LegacySftpOptions {
    const o = this.options;
    return {
      host: o.host,
      port: o.port,
      user: o.user,
      password: o.password,
      privateKey: o.privateKey,
      passphrase: o.passphrase,
      hostFingerprint: o.hostFingerprint,
      connectTimeoutMs: o.connectTimeoutMs,
      timeoutMs: o.timeoutMs,
      root: o.root,
    };
  }
}
