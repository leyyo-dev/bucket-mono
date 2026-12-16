import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from './namespace.ts';

/** A key, a metadata entry or another value of the call is not valid; `field` names it. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} refused the {{field}} of the call ({{op}})',
})
export class BucketInputError extends BadRequestError {}
