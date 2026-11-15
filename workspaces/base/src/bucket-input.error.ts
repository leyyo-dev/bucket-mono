import { BadRequestError, ErrorDef } from '@leyyo/core';

/** A key, a metadata entry or another value of the call is not valid; `field` names it. */
@ErrorDef({
  message: 'Bucket {{bucket}} refused the {{field}} of the call ({{op}})',
  fqn: 'leyyo.bucket.BucketInputError',
})
export class BucketInputError extends BadRequestError {}
