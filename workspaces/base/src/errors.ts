import {
  BadRequestError,
  BaseError,
  ConflictError,
  ContentTooLargeError,
  ErrorDef,
  GatewayTimeoutError,
  NotFoundError,
  RangeNotSatisfiableError,
  ServiceUnavailableError,
  type ErrorParams,
} from '@leyyo/core';

/**
 * The storage could not be reached or the connection broke; retrying later may help. The only
 * class that marks an optional connection down (503).
 */
@ErrorDef({
  message: 'Bucket {{bucket}} is unavailable ({{op}})',
  fqn: 'leyyo.bucket.BucketUnavailableError',
})
export class BucketUnavailableError extends ServiceUnavailableError {}

/**
 * The storage refused the credentials, the signature of the request or the permission: a problem
 * of the setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef({
  message: 'Bucket {{bucket}} refused the credentials or a right ({{op}})',
  fqn: 'leyyo.bucket.BucketAuthenticationError',
})
export class BucketAuthenticationError extends BaseError {}

/**
 * The bucket (container, folder) itself does not exist in the storage: a problem of the setup
 * (500), so it never marks the connection down.
 */
@ErrorDef({
  message: 'Bucket {{bucket}} does not exist in the storage ({{op}})',
  fqn: 'leyyo.bucket.BucketNotFoundError',
})
export class BucketNotFoundError extends BaseError {}

/**
 * One request did not finish in time, or the storage throttled it for now; retrying later may
 * help (504). The connection stays up.
 */
@ErrorDef({
  message: 'Bucket {{bucket}} did not finish the request in time ({{op}})',
  fqn: 'leyyo.bucket.BucketTimeoutError',
})
export class BucketTimeoutError extends GatewayTimeoutError {}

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

/**
 * `read` refused an object larger than its `maxBytes`, before buffering more of it; `maxBytes`
 * gives the limit. Stream it with `get` instead, or give a larger `maxBytes`.
 */
@ErrorDef({
  message: 'Bucket {{bucket}} has an object larger than {{maxBytes}} bytes to read ({{op}})',
  fqn: 'leyyo.bucket.BucketObjectTooLargeError',
})
export class BucketObjectTooLargeError extends ContentTooLargeError {}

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
  | typeof BucketTimeoutError
  | typeof BucketNotFoundError
  | typeof BucketObjectNotFoundError
  | typeof BucketConflictError
  | typeof BucketRangeError
  | typeof BucketInputError
  | typeof BucketObjectTooLargeError
  | typeof BucketStorageError;

/** The classes a driver may report with `BucketReportedError`, by name. */
const REPORTED: ReadonlyMap<string, BucketErrorClass> = new Map(
  [
    BucketUnavailableError,
    BucketAuthenticationError,
    BucketTimeoutError,
    BucketNotFoundError,
    BucketObjectNotFoundError,
    BucketConflictError,
    BucketRangeError,
    BucketInputError,
    BucketObjectTooLargeError,
    BucketStorageError,
  ].map((c) => [c.name, c]),
);

/**
 * A failure a driver reports itself, deep in its code, as one of the classes of the package
 * (`kind`): `mapError` of the base turns it into that class with the connection, the operation
 * and the key, which the driver need not know there. It never reaches a caller of the bucket.
 */
@ErrorDef({
  message: 'A bucket driver reported {{kind}}',
  fqn: 'leyyo.bucket.BucketReportedError',
})
export class BucketReportedError extends BaseError {
  /** Takes the class it stands for, a message for the cause chain and more params. */
  constructor(kind: BucketErrorClass, message?: string, params?: ErrorParams) {
    super(message ?? kind.name, { ...params, kind: kind.name });
  }

  /** The class of the package it stands for; `BucketStorageError` for an unknown name. */
  get kind(): BucketErrorClass {
    return REPORTED.get(String(this.params['kind'])) ?? BucketStorageError;
  }

  /** A reported failure of `kind`, caused by `cause` (an error of the library or a lower layer). */
  static of(kind: BucketErrorClass, message: string, cause: unknown): BucketReportedError {
    return BucketReportedError.from(cause, message, { kind: kind.name });
  }
}
