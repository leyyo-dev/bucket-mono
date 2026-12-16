import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from './namespace.ts';

/** An object of the key exists and the call was not allowed to overwrite it. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} already has an object of this key ({{op}})',
})
export class BucketConflictError extends ConflictError {}
