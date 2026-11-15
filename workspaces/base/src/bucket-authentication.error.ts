import { BaseError, ErrorDef } from '@leyyo/core';

/**
 * The storage refused the credentials, the signature of the request or the permission: a problem
 * of the setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef({
  message: 'Bucket {{bucket}} refused the credentials or a right ({{op}})',
  fqn: 'leyyo.bucket.BucketAuthenticationError',
})
export class BucketAuthenticationError extends BaseError {}
