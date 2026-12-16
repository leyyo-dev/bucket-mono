import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/** One request did not finish in time; retrying later may help (504). The connection stays up. */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} did not finish the request in time ({{op}})',
})
export class BucketTimeoutError extends GatewayTimeoutError {}
