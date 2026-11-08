import { HookSet, type SourceHook } from '@leyyo/core';

/**
 * The hook of the buckets (`docs/hooks.md` of leyyo/common-mono): `opened` when a connection
 * opens, `closed` when it closes. Attached with `buckets.hook(...)`.
 */
export type BucketHook = SourceHook;

/** The hooks attached with `buckets.hook(...)`; the base sends them its events. */
export const bucketHooks = new HookSet<BucketHook>('bucket', '@leyyo/bucket');
