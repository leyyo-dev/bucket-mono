import { BaseError, ErrorDef } from '@leyyo/core';

/**
 * The bucket (container, folder) itself does not exist in the storage: a problem of the setup
 * (500), so it never marks the connection down.
 */
@ErrorDef({
  message: 'Bucket {{bucket}} does not exist in the storage ({{op}})',
  fqn: 'leyyo.bucket.BucketNotFoundError',
})
export class BucketNotFoundError extends BaseError {}
