import { afterAll, beforeAll, describe, test } from 'vitest';
import { FsBench, type FsBenchCost, type FsBenchRound } from './fixtures/fs-bench.ts';

/** Every round is a whole upload and eight puts: few rounds, the first one not counted. */
const ROUNDS = { time: 0, iterations: 7, warmupTime: 0, warmupIterations: 1 } as const;

const fsBench = new FsBench();

/** A row of a table: a value of the rounds, read as the duration of the bench. */
const rowOf = (value: (round: FsBenchRound) => number) => {
  let index = 0;
  return async (): Promise<{ overriddenDuration: number }> => ({
    overriddenDuration: value(await fsBench.round(index++)),
  });
};

/** The four rows of a step of the round. */
const rowsOf = (step: (round: FsBenchRound) => FsBenchCost) =>
  [
    ['time', rowOf((r) => step(r).wallMs)],
    ['processor time of the process (every thread)', rowOf((r) => step(r).cpuMs)],
    ['processor time of the main thread', rowOf((r) => step(r).mainThreadMs)],
    ['longest delay of the event loop', rowOf((r) => step(r).loopMaxMs)],
  ] as const;

describe(`a BucketFs bucket in the temp folder, in this process: an upload of ${String(FsBench.parts)} parts of 5 MiB (192 MiB), its completion, and puts of 8 MiB of bytes; every row in ms`, () => {
  beforeAll(() => fsBench.start(), 120_000);
  afterAll(async () => {
    // Under the tables: the median and the least of the rounds (a busy machine adds to the rest).
    const steps = { putPart: 'part', completeMultipart: 'complete', put: 'put' } as const;
    for (const [name, step] of Object.entries(steps)) {
      const cells: string[] = [];
      for (const cost of ['wallMs', 'cpuMs', 'mainThreadMs', 'loopMaxMs'] as const) {
        const value = (r: FsBenchRound): number => r[step][cost];
        cells.push(
          `${cost} ${(await fsBench.median(value)).toFixed(1)} (least ${(await fsBench.least(value)).toFixed(1)})`,
        );
      }
      process.stderr.write(`  ${name}: ${cells.join(', ')}\n`);
    }
    process.stderr.write(`  load ${FsBench.load}, Node.js ${process.version}\n`);
    await fsBench.stop();
  });

  test('putPart, per part of 5 MiB', async ({ bench }) => {
    await bench.compare(...rowsOf((r) => r.part).map(([name, row]) => bench(name, row)), ROUNDS);
  });

  test('completeMultipart of the 192 MiB', async ({ bench }) => {
    await bench.compare(
      ...rowsOf((r) => r.complete).map(([name, row]) => bench(name, row)),
      ROUNDS,
    );
  });

  test('put of 8 MiB of bytes, per put', async ({ bench }) => {
    await bench.compare(...rowsOf((r) => r.put).map(([name, row]) => bench(name, row)), ROUNDS);
  });
});
