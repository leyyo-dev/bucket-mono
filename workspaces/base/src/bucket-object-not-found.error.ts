import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/** No object of the key. */
@ErrorDef(FQN, {
  message: 'Bucket {{bucket}} has no object of this key ({{op}})',
})
export class BucketObjectNotFoundError extends NotFoundError {}
