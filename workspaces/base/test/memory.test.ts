import { afterAll } from 'vitest';
import { buckets } from '@leyyo/bucket';
import { bucketSuite, MemoryBucket } from '@leyyo/bucket/testing';

afterAll(() => {
  buckets.$testReset();
});

// The memory bucket passes the suite every driver passes (prv.6.8).
bucketSuite(6, {
  attach: (name, prefix) => MemoryBucket.create(name).bucket({ name: 'suite', prefix }).attach(),
});
