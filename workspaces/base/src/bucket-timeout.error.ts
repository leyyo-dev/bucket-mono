import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';

/** One request did not finish in time; retrying later may help (504). The connection stays up. */
@ErrorDef({
  message: 'Bucket {{bucket}} did not finish the request in time ({{op}})',
  fqn: 'leyyo.bucket.BucketTimeoutError',
})
export class BucketTimeoutError extends GatewayTimeoutError {}
