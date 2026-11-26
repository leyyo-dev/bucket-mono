import { afterAll } from 'vitest';
import { buckets } from '@leyyo/bucket';
import { BucketMemory } from '@leyyo/bucket/testing';
import { bucketSuite } from '@leyyo/bucket/testing/suite';

afterAll(() => {
  buckets.$testReset();
});

// The memory bucket passes the suite every driver passes (prv.6.8).
bucketSuite(6, {
  attach: (name, prefix) => BucketMemory.create(name).configure({ name: 'suite', prefix }).attach(),
});
