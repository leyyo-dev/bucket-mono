import { BaseError, ErrorDef, type ErrorParams } from '@leyyo/core';
import { BucketUnavailableError } from './bucket-unavailable.error.ts';
import { BucketAuthenticationError } from './bucket-authentication.error.ts';
import { BucketNotFoundError } from './bucket-not-found.error.ts';
import { BucketTimeoutError } from './bucket-timeout.error.ts';
import { BucketQuotaError } from './bucket-quota.error.ts';
import { BucketObjectNotFoundError } from './bucket-object-not-found.error.ts';
import { BucketConflictError } from './bucket-conflict.error.ts';
import { BucketRangeError } from './bucket-range.error.ts';
import { BucketInputError } from './bucket-input.error.ts';
import { BucketObjectTooLargeError } from './bucket-object-too-large.error.ts';
import { BucketFullError } from './bucket-full.error.ts';
import { BucketStorageError } from './bucket-storage.error.ts';
import type { BucketErrorClass } from './base.ts';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/** The classes a driver may report with `BucketReportedError`, by name. */
const REPORTED: ReadonlyMap<string, BucketErrorClass> = new Map(
  [
    BucketUnavailableError,
    BucketAuthenticationError,
    BucketTimeoutError,
    BucketQuotaError,
    BucketNotFoundError,
    BucketObjectNotFoundError,
    BucketConflictError,
    BucketRangeError,
    BucketInputError,
    BucketObjectTooLargeError,
    BucketFullError,
    BucketStorageError,
  ].map((c) => [c.name, c]),
);

/**
 * A failure a driver reports itself, deep in its code, as one of the classes of the package
 * (`kind`): `mapError` of the base turns it into that class with the connection, the operation
 * and the key, which the driver need not know there. It never reaches a caller of the bucket.
 */
@ErrorDef(FQN, {
  message: 'A bucket driver reported {{kind}}',
  internalParams: BUCKET_INTERNAL_PARAMS,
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
