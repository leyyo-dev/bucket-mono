import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The storage throttled the request: a rate limit or a request quota (S3's `SlowDown`, Azure's
 * `ServerBusy`, a 429); retrying later or slower may help (429, the user's decision of 2026-11-15:
 * throttling and quotas of a dependency are 429 in every leyyo package, never 504 or 503). The
 * connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} refused the request: a limit was reached ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketQuotaError extends TooManyRequestsError {}
