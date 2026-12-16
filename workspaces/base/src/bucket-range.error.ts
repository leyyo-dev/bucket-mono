import { ErrorDef, RangeNotSatisfiableError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/** The range starts after the end of the object. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} cannot give this range of the object ({{op}})',
})
export class BucketRangeError extends RangeNotSatisfiableError {}
