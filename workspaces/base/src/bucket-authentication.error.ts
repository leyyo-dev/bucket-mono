import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The storage refused the credentials, the signature of the request or the permission: a problem
 * of the setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} refused the credentials or a right ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketAuthenticationError extends BaseError {}
