import { ContentTooLargeError, ErrorDef } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * `read` refused an object larger than its `maxBytes`, before buffering more of it; `maxBytes`
 * gives the limit. Stream it with `get` instead, or give a larger `maxBytes`.
 */
@ErrorDef(FQN, {
  message: 'Bucket {{connection}} has an object larger than {{maxBytes}} bytes to read ({{op}})',
})
export class BucketObjectTooLargeError extends ContentTooLargeError {}
