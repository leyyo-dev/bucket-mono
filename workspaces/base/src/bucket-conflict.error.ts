import { ConflictError, ErrorDef } from '@leyyo/core';

/** An object of the key exists and the call was not allowed to overwrite it. */
@ErrorDef({
  message: 'Bucket {{bucket}} already has an object of this key ({{op}})',
  fqn: 'leyyo.bucket.BucketConflictError',
})
export class BucketConflictError extends ConflictError {}
