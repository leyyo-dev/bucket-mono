import { ErrorDef, InsufficientStorageError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The storage has no room for the bytes: a full disk or a used-up disk quota (507). Reads and
 * deletes go on, so the connection stays up; `BucketQuotaError` is the limit on requests.
 */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} has no room left ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketFullError extends InsufficientStorageError {}
