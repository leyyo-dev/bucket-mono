// Run by test/gaps.test.ts in a Vitest of its own: the suite on the memory bucket with the gaps of
// BUCKET_SUITE_GAPS (JSON), so it fails at collection or passes with the gaps skipped.
import { afterAll } from 'vitest';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { bucketSuite } from '@leyyo/bucket-testing';

afterAll(() => {
  buckets.$testReset();
});

bucketSuite(1, {
  attach: (name, prefix) => BucketMemory.create(name).configure({ name: 'suite', prefix }).attach(),
  gaps: JSON.parse(process.env['BUCKET_SUITE_GAPS'] ?? '{}') as Record<string, string>,
});
