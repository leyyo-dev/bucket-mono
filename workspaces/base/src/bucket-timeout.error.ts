import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BUCKET_INTERNAL_PARAMS } from './internal-params.ts';

/** One request did not finish in time; retrying later may help (504). The connection stays up. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} did not finish the request in time ({{op}})',
  internalParams: BUCKET_INTERNAL_PARAMS,
})
export class BucketTimeoutError extends GatewayTimeoutError {}
