import { ErrorDef, NotFoundError } from '@leyyo/core';

/** No object of the key. */
@ErrorDef({
  message: 'Bucket {{bucket}} has no object of this key ({{op}})',
  fqn: 'leyyo.bucket.BucketObjectNotFoundError',
})
export class BucketObjectNotFoundError extends NotFoundError {}
