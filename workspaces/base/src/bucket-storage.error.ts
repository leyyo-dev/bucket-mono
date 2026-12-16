import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './namespace.ts';

/** Any other failure of the storage or its library. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} failed ({{op}})',
})
export class BucketStorageError extends BaseError {}
