import { builtin, registry } from '@leyyo/core';
import type { Bucket } from './bucket.ts';
import { buckets, type BucketClass } from './pool.ts';

/** What `@InjectBucket` was given. */
interface InjectBucketOptions {
  readonly cls?: BucketClass<Bucket>;
  readonly name?: string;
}

const injectBucketDef = builtin('leyyo.bucket.InjectBucket', () =>
  registry.define<InjectBucketOptions>({
    fqn: 'leyyo.bucket.InjectBucket',
    targets: ['accessor'],
    category: 'di',
    tags: ['bucket'],
    replace: ({ cls, name }) => ({
      get: (): Bucket => (cls === undefined ? buckets.get(name) : buckets.get(cls, name)),
    }),
  }),
);

/** The accessor decorator of `@InjectBucket`. */
type BucketAccessorDecorator<T> = <This>(
  target: ClassAccessorDecoratorTarget<This, T>,
  context: ClassAccessorDecoratorContext<This, T>,
) => ClassAccessorDecoratorResult<This, T>;

/**
 * Injects a bucket of the pool, read on every access, so the order of setup and
 * bootstrap does not matter: `@InjectBucket('avatars') accessor avatars!: Bucket`, typed with
 * `@InjectBucket(S3Bucket, 'avatars') accessor s3!: S3Bucket`. Without a name it is
 * `default`; a missing connection, or one of another class, throws on access.
 */
export const InjectBucket = injectBucketDef.factory(
  <D extends Bucket = Bucket>(
    clsOrName?: BucketClass<D> | string,
    name?: string,
  ): BucketAccessorDecorator<D> => {
    const options: InjectBucketOptions =
      typeof clsOrName === 'string'
        ? { name: clsOrName }
        : clsOrName === undefined
          ? {}
          : { cls: clsOrName, ...(name === undefined ? {} : { name }) };
    return injectBucketDef.decorate(options) as unknown as BucketAccessorDecorator<D>;
  },
);
