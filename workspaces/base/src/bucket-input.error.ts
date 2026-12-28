import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/** A key, a metadata entry or another value of the call is not valid; `field` names it. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} refused the {{field}} of the call ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketInputError extends BadRequestError {}
