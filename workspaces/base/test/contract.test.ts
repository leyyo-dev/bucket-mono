import { connections } from '@leyyo/core';
import '@leyyo/app-infra';
import { health, metrics, MetricsService } from '@leyyo/app-infra';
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
  setup: (name) => FakeBucket.create(name).configure({ name: 'files' }),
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
  health,
  inject: (name) => InjectBucket(name),
  metrics: {
    service: () => new MetricsService(),
    attach: (service) => {
      bucketMetrics.attach(service);
    },
    render: (service) => service.render(),
  },
  reset: () => {
    connections.$testReset();
    health.$testReset();
    bucketMetrics.$testReset();
    // The host attaches the metrics to the service of the process; a new attach needs it empty.
    metrics.registry.clear();
  },
});
