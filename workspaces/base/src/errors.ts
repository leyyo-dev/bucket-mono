import {
  BadRequestError,
  BaseError,
  ConflictError,
  ErrorDef,
  NotFoundError,
  RangeNotSatisfiableError,
  ServiceUnavailableError,
} from '@leyyo/core';

/**
 * The storage could not be reached, the connection broke, it throttled the request or the request
 * timed out; retrying later may help.
 */
@ErrorDef({
  message: 'Bucket {{bucket}} is unavailable ({{op}})',
  fqn: 'leyyo.bucket.BucketUnavailableError',
})
export class BucketUnavailableError extends ServiceUnavailableError {}

/** The storage refused the credentials, the signature of the request or the permission. */
@ErrorDef({
  message: 'Bucket {{bucket}} refused the credentials ({{op}})',
  fqn: 'leyyo.bucket.BucketAuthenticationError',
})
export class BucketAuthenticationError extends ServiceUnavailableError {}

/** The bucket (container, folder) itself does not exist in the storage. */
@ErrorDef({
  message: 'Bucket {{bucket}} does not exist in the storage ({{op}})',
  fqn: 'leyyo.bucket.BucketNotFoundError',
})
export class BucketNotFoundError extends ServiceUnavailableError {}

/** No object of the key. */
@ErrorDef({
  message: 'Bucket {{bucket}} has no object of this key ({{op}})',
  fqn: 'leyyo.bucket.BucketObjectNotFoundError',
})
export class BucketObjectNotFoundError extends NotFoundError {}

/** An object of the key exists and the call was not allowed to overwrite it. */
@ErrorDef({
  message: 'Bucket {{bucket}} already has an object of this key ({{op}})',
  fqn: 'leyyo.bucket.BucketConflictError',
})
export class BucketConflictError extends ConflictError {}

/** The range starts after the end of the object. */
@ErrorDef({
  message: 'Bucket {{bucket}} cannot give this range of the object ({{op}})',
  fqn: 'leyyo.bucket.BucketRangeError',
})
export class BucketRangeError extends RangeNotSatisfiableError {}

/** A key, a metadata entry or another value of the call is not valid; `field` names it. */
@ErrorDef({
  message: 'Bucket {{bucket}} refused the {{field}} of the call ({{op}})',
  fqn: 'leyyo.bucket.BucketInputError',
})
export class BucketInputError extends BadRequestError {}

/** Any other failure of the storage or its library. */
@ErrorDef({
  message: 'Bucket {{bucket}} failed ({{op}})',
  fqn: 'leyyo.bucket.BucketStorageError',
})
export class BucketStorageError extends BaseError {}

/** One of the error classes of the package; a driver maps the errors of its library to them. */
export type BucketErrorClass =
  | typeof BucketUnavailableError
  | typeof BucketAuthenticationError
  | typeof BucketNotFoundError
  | typeof BucketObjectNotFoundError
  | typeof BucketConflictError
  | typeof BucketRangeError
  | typeof BucketInputError
  | typeof BucketStorageError;
