import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/** An object of the key exists and the call was not allowed to overwrite it. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} already has an object of this key ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketConflictError extends ConflictError {}
