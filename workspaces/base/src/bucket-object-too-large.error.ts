import { ContentTooLargeError, ErrorDef } from '@leyyo/core';

/**
 * `read` refused an object larger than its `maxBytes`, before buffering more of it; `maxBytes`
 * gives the limit. Stream it with `get` instead, or give a larger `maxBytes`.
 */
@ErrorDef({
  message: 'Bucket {{bucket}} has an object larger than {{maxBytes}} bytes to read ({{op}})',
  fqn: 'leyyo.bucket.BucketObjectTooLargeError',
})
export class BucketObjectTooLargeError extends ContentTooLargeError {}
