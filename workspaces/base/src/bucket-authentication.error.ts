import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The storage refused the credentials, the signature of the request or the permission: a problem
 * of the setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} refused the credentials or a right ({{op}})',
})
export class BucketAuthenticationError extends BaseError {}
