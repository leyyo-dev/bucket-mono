import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { BucketPart } from '@leyyo/bucket';
import { BucketFs } from '@leyyo/bucket-fs';

/** One mebibyte. */
const MIB = 1024 * 1024;

/** What a step of a round cost. */
export interface FsBenchCost {
  /** The time from the call to its answer, ms. */
  readonly wallMs: number;
  /** The processor time of the process, every thread (the thread pool of the files and hashes too), ms. */
  readonly cpuMs: number;
  /** The processor time of the main thread alone, ms: what the event loop cannot give to others. */
  readonly mainThreadMs: number;
  /** How late the event loop ran at most (`monitorEventLoopDelay`, 1 ms), ms. */
  readonly loopMaxMs: number;
}

/** A round: an upload in parts and plain puts, each measured on its own. */
export interface FsBenchRound {
  /** A `putPart` of 5 MiB: the cost of all of them, divided by their number (the loop delay: the longest). */
  readonly part: FsBenchCost;
  /** The `completeMultipart` of the parts, 192 MiB. */
  readonly complete: FsBenchCost;
  /** A `put` of 8 MiB of bytes: the cost of all of them, divided by their number (the loop delay: the longest). */
  readonly put: FsBenchCost;
}

/**
 * A file system bucket in a folder of the system's temp folder and the rounds measured on it, in
 * this process. The rounds are kept by their number, so the rows of a table read the same calls.
 */
export class FsBench {
  /** The bytes of a part: S3's smallest, what `@leyyo/file-chunked-files` writes. */
  static readonly PART_BYTES = 5 * MIB;
  /** The bytes of a plain put. */
  static readonly PUT_BYTES = 8 * MIB;
  /** The bytes of an upload: 24 tus chunks of 8 MiB. */
  static readonly UPLOAD_BYTES = 192 * MIB;
  /** The plain puts of a round. */
  static readonly PUTS = 8;

  /** The load average of the machine over the last minute, for the text that quotes a number. */
  static get load(): string {
    return (loadavg()[0] ?? 0).toFixed(1);
  }

  /** The parts of an upload: every one of `PART_BYTES` but the last. */
  static get parts(): number {
    return Math.ceil(FsBench.UPLOAD_BYTES / FsBench.PART_BYTES);
  }

  private _folder = '';
  private _opening: Promise<BucketFs> | undefined;
  private readonly _bytes = randomBytes(FsBench.PUT_BYTES);
  private readonly _rounds = new Map<number, Promise<FsBenchRound>>();
  private _count = 0;

  /** Opens the bucket and runs a small round, so the code is warm. */
  async start(): Promise<void> {
    const bucket = await this._open();
    await this._upload(bucket, 2 * FsBench.PART_BYTES);
    await bucket.put('warm', this._bytes);
  }

  /** Closes the bucket and removes its folder. */
  async stop(): Promise<void> {
    await (await this._opening)?.close();
    await rm(this._folder, { recursive: true, force: true });
  }

  /** The round of a number, measured; run once, read by every row. */
  round(index: number): Promise<FsBenchRound> {
    let round = this._rounds.get(index);
    if (round === undefined) {
      // One after the other: two rounds at once would measure each other.
      const before = this._rounds.get(index - 1) ?? Promise.resolve();
      round = before.then(() => this._measure());
      this._rounds.set(index, round);
    }
    return round;
  }

  /** The median of a value over the rounds run so far. */
  async median(value: (round: FsBenchRound) => number): Promise<number> {
    const rounds = await Promise.all(this._rounds.values());
    const sorted = rounds.map(value).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  }

  /** The smallest of a value over the rounds run so far: the round the machine disturbed least. */
  async least(value: (round: FsBenchRound) => number): Promise<number> {
    const rounds = await Promise.all(this._rounds.values());
    return Math.min(...rounds.map(value));
  }

  /** The bucket, opened once in a folder of its own. */
  private _open(): Promise<BucketFs> {
    this._opening ??= (async (): Promise<BucketFs> => {
      this._folder = await mkdtemp(join(tmpdir(), 'leyyo-bucket-fs-bench-'));
      const bucket = BucketFs.create('bench')
        .configure({ name: 'bench', root: this._folder, shouldCreate: true })
        .attach();
      await bucket.connect();
      return bucket;
    })();
    return this._opening;
  }

  private async _measure(): Promise<FsBenchRound> {
    const bucket = await this._open();
    const { part, complete } = await this._upload(bucket, FsBench.UPLOAD_BYTES);
    const key = `put-${String(this._count++)}`;
    const put = await this._costOf(FsBench.PUTS, async () => {
      for (let index = 0; index < FsBench.PUTS; index++) {
        await bucket.put(key, this._bytes);
      }
    });
    await bucket.delete(key);
    return { part, complete, put };
  }

  /** An upload of `bytes` in parts and its completion, each measured; the object is deleted. */
  private async _upload(
    bucket: BucketFs,
    bytes: number,
  ): Promise<{ part: FsBenchCost; complete: FsBenchCost }> {
    const key = `upload-${String(this._count++)}`;
    const upload = await bucket.startMultipart(key);
    const count = Math.ceil(bytes / FsBench.PART_BYTES);
    const parts: BucketPart[] = [];
    const part = await this._costOf(count, async () => {
      for (let index = 0; index < count; index++) {
        const size = Math.min(FsBench.PART_BYTES, bytes - index * FsBench.PART_BYTES);
        parts.push(await bucket.putPart(upload, index + 1, this._bytes.subarray(0, size)));
      }
    });
    const complete = await this._costOf(1, () => bucket.completeMultipart(upload, parts));
    await bucket.delete(key);
    return { part, complete };
  }

  /** The cost of `work`, divided by the `calls` it makes; the loop delay is the longest of them all. */
  private async _costOf(calls: number, work: () => Promise<unknown>): Promise<FsBenchCost> {
    const loop = monitorEventLoopDelay({ resolution: 1 });
    const cpu = process.cpuUsage();
    const thread = process.threadCpuUsage();
    const started = performance.now();
    loop.enable();
    await work();
    loop.disable();
    const wallMs = performance.now() - started;
    const used = process.cpuUsage(cpu);
    const main = process.threadCpuUsage(thread);
    return {
      wallMs: wallMs / calls,
      cpuMs: (used.user + used.system) / 1000 / calls,
      mainThreadMs: (main.user + main.system) / 1000 / calls,
      // The histogram counts how late a timer of 1 ms fired, so the timer's own 1 ms is in it.
      loopMaxMs: loop.max / 1e6,
    };
  }
}
