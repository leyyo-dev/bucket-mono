import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The bucket (container, folder) itself does not exist in the storage: a problem of the setup
 * (500), so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} does not exist in the storage ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketNotFoundError extends BaseError {}
