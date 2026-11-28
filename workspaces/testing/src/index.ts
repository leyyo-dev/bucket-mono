// The shared tests of the bucket packages. They need Vitest, so they live in this test-only
// package (a dev dependency); the fakes that need no Vitest stay in `@leyyo/bucket/testing`.
import './guard.ts';

export { bucketSuite, type BucketSuiteFetch, type BucketSuiteTarget } from './suite.ts';
