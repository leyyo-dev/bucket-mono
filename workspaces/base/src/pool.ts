import {
  dataSourcePools,
  DeveloperError,
  type DataSourceClass,
  type DataSourcePool,
} from '@leyyo/core';
import type { BucketBase } from './base.ts';
import { bucketHooks, type BucketHook } from './hooks.ts';

/**
 * A class of buckets, abstract ones included. Only its prototype and name are needed, so
 * classes with a protected constructor (every driver) fit too.
 */
export type BucketBaseClass<D extends BucketBase> = DataSourceClass<D>;

/**
 * The buckets of the process, by name (the pool of `@leyyo/core`): `get` throws `leyyo.bucket.not-found`, `leyyo.bucket.wrong-class`; `hook(...)` takes
 * a `BucketHook` or a transport. A read attaches the setups left without `.attach()` first.
 */
export type BucketPool = DataSourcePool<BucketBase, BucketHook>;

/** The buckets of the process: `buckets.get('reports')`. */
export const buckets: BucketPool = dataSourcePools.create<BucketBase, BucketHook>({
  hooks: bucketHooks,
  resetKey: 'leyyo.bucket.buckets',
  errors: {
    notFound: (name) =>
      new DeveloperError('leyyo.bucket.not-found', 'No bucket of this name', {
        name,
        hint: 'Only the buckets of setups made in the application are in the pool, under the name given to the setup (main without one).',
        fix: `Create the bucket's setup with this name, e.g. BucketS3.named('${name}').configure(BUCKET_S3_CONFIG), or ask for a name that was given.`,
      }),
    wrongClass: (name, expected, found) =>
      new DeveloperError(
        'leyyo.bucket.wrong-class',
        'The bucket of this name is of another class',
        {
          name,
          expected,
          actual: found.constructor.name,
          hint: 'A name belongs to one bucket; asking for it with a class checks that the bucket is of that class.',
          fix: `Ask with the bucket's own class, buckets.get(${found.constructor.name}, '${name}'), or with BucketBase; or use the name of the ${expected} bucket.`,
        },
      ),
    duplicateName: (bucket) =>
      new DeveloperError(
        'leyyo.bucket.duplicate-name',
        'A bucket of this name is already attached',
        {
          name: bucket.name,
          hint: 'Buckets are looked up and injected by name, so every name is attached once.',
          fix: `Give the other setup another name: ${bucket.constructor.name}.named('other-name').configure(...); a setup without a name is main.`,
        },
      ),
  },
});
