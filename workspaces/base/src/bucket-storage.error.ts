import { BaseError, ErrorDef } from '@leyyo/core';

/** Any other failure of the storage or its library. */
@ErrorDef({
  message: 'Bucket {{bucket}} failed ({{op}})',
  fqn: 'leyyo.bucket.BucketStorageError',
})
export class BucketStorageError extends BaseError {}
