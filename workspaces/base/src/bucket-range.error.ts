import { ErrorDef, RangeNotSatisfiableError } from '@leyyo/core';

/** The range starts after the end of the object. */
@ErrorDef({
  message: 'Bucket {{bucket}} cannot give this range of the object ({{op}})',
  fqn: 'leyyo.bucket.BucketRangeError',
})
export class BucketRangeError extends RangeNotSatisfiableError {}
