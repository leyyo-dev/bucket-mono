import { connections } from '@leyyo/core';
import {
  BucketHost,
  bucketMetrics,
  buckets,
  BucketUnavailableError,
  InjectBucket,
} from '@leyyo/bucket';
import { dataSourceContractSuite } from '@leyyo/test/vitest';
import { FakeBucket, fakeLibraryError } from './fake.ts';

dataSourceContractSuite(10, {
  area: 'bucket',
  tech: 'memory',
  pool: buckets,
  // The contract opens every connection at bootstrap: eager, as before buckets opened on their
  // first call (broker-308); the lazy open is covered by bucket-t279 and bucket-t280.
  setup: (name) => FakeBucket.create(name).configure({ name: 'files', eager: true }),
  bare: (name) => FakeBucket.create(name),
  host: () => new BucketHost(),
  operate: (bucket) => bucket.put('contract.txt', 'x'),
  unavailable: BucketUnavailableError,
  // Every connection of the suite comes from `setup`, so it is a FakeBucket.
  failOpen: (bucket, isFailing) => {
    (bucket as FakeBucket).failCheck = isFailing
      ? fakeLibraryError('network', 'refused')
      : undefined;
  },
  drop: (bucket, isDropped) => {
    (bucket as FakeBucket).isDropped = isDropped;
  },
  inject: (name) => InjectBucket(name),
  infra: true,
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    bucketMetrics.$testReset();
  },
});
