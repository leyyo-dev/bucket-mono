import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/** No object of the key. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} has no object of this key ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketObjectNotFoundError extends NotFoundError {}
