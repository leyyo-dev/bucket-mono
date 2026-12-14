<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
░██                           ░██                  ░██
░██                           ░██                  ░██
░████████ ░██    ░██ ░███████ ░██    ░██░███████░████████
░██    ░██░██    ░██░██    ░██░██   ░██░██    ░██  ░██
░██    ░██░██    ░██░██       ░███████ ░█████████  ░██
░███   ░██░██   ░███░██    ░██░██   ░██░██         ░██
░██░█████  ░█████░██ ░███████ ░██    ░██░███████    ░████

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 bucket
🟩 testing
🟩 stable
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

Runtime: Node.js only (test tooling).

# @leyyo/bucket-testing

The shared tests of the bucket packages, on Vitest: every package built on `@leyyo/bucket` runs
them from its own test file against its own connection, so all of them keep the same behaviour.

```bash
npm install --save-dev vitest @leyyo/bucket-testing
```

```ts
import { bucketSuite } from '@leyyo/bucket-testing';

bucketSuite(2, { attach, fetchLink });
```

It is a test package: a dev dependency of tests only, never a dependency of production code, so
an application installed with `npm ci --omit=dev` carries neither it nor Vitest. The fakes that
need no Vitest (memory drivers and helpers) stay in `@leyyo/bucket/testing`.

## Exports

- `bucketSuite`: the behaviour every bucket driver must have; it works under a prefix of its own, deletes what it wrote and closes the bucket at the end.

A storage that differs in a way its driver cannot change skips a test with `gaps`, keyed by the
test's id, with the reason:

```ts
bucketSuite(2, {
  attach,
  gaps: {
    'bucket-t47': 'SeaweedFS takes application/octet-stream as no type and sniffs the content',
  },
});
```

A gap that names no test of the suite (a mistyped id, a removed test, the old `'1.3'` form) fails
the file when Vitest collects it (`DeveloperError` `leyyo.bucket.unknown-gap`), also when the
suite is skipped for want of a server, so a gap never stops applying unseen.

Types:

- `BucketSuiteTarget`: what the suite runs on.
- `BucketSuiteFetch`: what a link test sends: `fetch`, or a function that answers the link another way.
