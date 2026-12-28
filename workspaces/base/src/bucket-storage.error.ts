import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/** Any other failure of the storage or its library. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} failed ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketStorageError extends BaseError {}
