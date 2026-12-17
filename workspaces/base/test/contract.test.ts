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
  // The contract opens every connection at bootstrap: eager; `lazy` tests the open on the first
  // call (dsr.3.8), bucket-t279, bucket-t280 and bucket-t285 what is the area's own.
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
  lazy: {
    setup: (name) => FakeBucket.create(name).configure({ name: 'files', eager: false }),
    native: (bucket) => bucket.native,
    hold: (bucket) => {
      let release = (): void => undefined;
      (bucket as FakeBucket).openGate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        release();
      };
    },
  },
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    bucketMetrics.$testReset();
  },
});
