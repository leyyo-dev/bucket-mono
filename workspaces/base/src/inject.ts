import { builtin, connections, registry } from '@leyyo/core';
import type { BucketBase } from './base.ts';
import { buckets, type BucketBaseClass } from './pool.ts';
import { FQN } from './leyyo/namespace.ts';

/** What `@InjectBucket` was given. */
interface InjectBucketOptions {
  readonly cls?: BucketBaseClass<BucketBase>;
  readonly name?: string;
}

const injectBucketDef = builtin(FQN.of('InjectBucket'), () =>
  registry.define<InjectBucketOptions, 'accessor'>({
    fqn: FQN.of('InjectBucket'),
    targets: ['accessor'],
    category: 'di',
    tags: ['bucket'],
    replace: ({ cls, name }) => ({
      get(this: object): BucketBase {
        const bucket = cls === undefined ? buckets.get(name) : buckets.get(cls, name);
        // The class that injects it uses it (`usedBy` of /infra/ready).
        connections.find('bucket', bucket.name)?.use(this.constructor.name);
        return bucket;
      },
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
 * bootstrap does not matter: `@InjectBucket('avatars') accessor avatars!: BucketBase`, typed with
 * `@InjectBucket(BucketS3, 'avatars') accessor s3!: BucketS3`. Without a name it is
 * `main`; a missing connection, or one of another class, throws on access.
 */
export const InjectBucket = injectBucketDef.factory(
  <D extends BucketBase = BucketBase>(
    clsOrName?: BucketBaseClass<D> | string,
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
