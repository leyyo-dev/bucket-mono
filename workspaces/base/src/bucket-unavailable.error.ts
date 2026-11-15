import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';

/**
 * The storage could not be reached or the connection broke; retrying later may help. The only
 * class that marks an optional connection down (503).
 */
@ErrorDef({
  message: 'Bucket {{bucket}} is unavailable ({{op}})',
  fqn: 'leyyo.bucket.BucketUnavailableError',
})
export class BucketUnavailableError extends ServiceUnavailableError {}
