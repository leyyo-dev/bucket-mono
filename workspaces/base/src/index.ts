import './guard.ts';
import type { MetricBackend } from '@leyyo/core';

export {
  BUCKET_DEFAULT_NAME,
  BucketBase,
  type BucketBaseLeyyo,
  type BucketOptions,
  type BucketRoot,
  type BucketSettings,
  type BucketBody,
  type BucketCopyOptions,
  type BucketGetOptions,
  type BucketLinkMethod,
  type BucketLinkRequest,
  type BucketListItem,
  type BucketListOptions,
  type BucketListRequest,
  type BucketListResult,
  type BucketMetadata,
  type BucketObject,
  type BucketObjectInfo,
  type BucketPutOptions,
  type BucketReadOptions,
  type BucketPutResult,
  type BucketRange,
  type BucketSignOptions,
  type BucketWrite,
} from './base.ts';
export { BucketAuthenticationError } from './bucket-authentication.error.ts';
export { BucketConflictError } from './bucket-conflict.error.ts';
export { BucketInputError } from './bucket-input.error.ts';
export { BucketNotFoundError } from './bucket-not-found.error.ts';
export { BucketObjectNotFoundError } from './bucket-object-not-found.error.ts';
export { BucketObjectTooLargeError } from './bucket-object-too-large.error.ts';
export { BucketQuotaError } from './bucket-quota.error.ts';
export { BucketRangeError } from './bucket-range.error.ts';
export { BucketReportedError } from './bucket-reported.error.ts';
export { BucketStorageError } from './bucket-storage.error.ts';
export { BucketTimeoutError } from './bucket-timeout.error.ts';
export { BucketUnavailableError } from './bucket-unavailable.error.ts';
export type { BucketErrorClass } from './base.ts';
export { BucketHost } from './host.ts';
export type { BucketHook } from './hooks.ts';
export { InjectBucket } from './inject.ts';
export {
  bucketMetrics,
  type BucketMetrics,
  type BucketOperation,
  type OperationResult,
} from './metrics.ts';

/**
 * @deprecated The bucket base creates its metrics through `metricFactory` of `@leyyo/core` and takes no
 * factory any more; use `MetricBackend` of `@leyyo/core`. This alias goes away in the next release.
 */
export type MetricFactory = MetricBackend;
export { bucketPager, type BucketPager } from './pager.ts';
export { buckets, type BucketBaseClass, type BucketPool } from './pool.ts';
export { BucketCommonConfig } from './config/common-config.dto.ts';
export { BucketSetup, type BucketFactory, type BucketSetupLeyyo } from './setup.ts';
