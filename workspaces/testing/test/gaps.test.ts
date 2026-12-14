import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';

// A collection error fails the whole file, so the suite is collected in a Vitest of its own.
const root = fileURLToPath(new URL('..', import.meta.url));
const vitest = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));

/** Collects test/fixtures/gaps.fixture.ts with `gaps`; its exit status and output. */
const collect = (gaps: Record<string, string>): { status: number | null; output: string } => {
  const run = spawnSync(
    process.execPath,
    [vitest, 'run', '--config', 'test/fixtures/vitest.fixture.config.ts', '--passWithNoTests'],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, BUCKET_SUITE_GAPS: JSON.stringify(gaps), NO_COLOR: '1' },
    },
  );
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
};

describe(`bucketSuite gaps`, () => {
  test(`[bucket-t324] gaps are keyed by test id; a gap that names no test of the suite fails the file at collection`, () => {
    const known = collect({ 'bucket-t47': 'sniffs the type', 'bucket-t62': 'no links' });
    assert.equal(known.status, 0, known.output);
    const unknown = collect({ '1.3': 'the old form of a key', 'bucket-t47': 'sniffs the type' });
    assert.notEqual(unknown.status, 0, unknown.output);
    assert.match(unknown.output, /A gap of the bucket suite names no test of it/);
    assert.match(unknown.output, /'1\.3'/);
    assert.doesNotMatch(unknown.output, /'bucket-t47'/);
  }, 60_000);
});
