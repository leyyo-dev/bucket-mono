import { ErrorDef, RangeNotSatisfiableError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/** The range starts after the end of the object. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} cannot give this range of the object ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketRangeError extends RangeNotSatisfiableError {}
