import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The storage could not be reached or the connection broke; retrying later may help. The only
 * class that marks an optional connection down (503).
 */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} is unavailable ({{op}})',
})
export class BucketUnavailableError extends ServiceUnavailableError {}
