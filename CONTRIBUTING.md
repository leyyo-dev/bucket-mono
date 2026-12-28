# Contributing

Leyyo monorepo of object storages (the leyyo `mon` rules). The base package `@leyyo/bucket` lives
in `workspaces/base`; every driver is `@leyyo/bucket-{role}` in `workspaces/{role}`. The root
`workspaces` field lists them in build order. The design and its decisions are in
`docs/design.md`, the later phases in `docs/todo.md` of leyyo/common-mono; `workspaces.md` lists the drivers. The
developer tools (version, commit, publish, banner) come from the global leyyo CLI
(`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests. `vitest` (the shared suite) is an
  optional peer of the base. Health and metrics go through the contracts of `@leyyo/core`; the
  packages never depend on `@leyyo/app-infra`.
- `@leyyo/bucket` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only and re-exported only from its `/sdk`
  entry, never its main one (`dsr.3.8`): `s3`, `Upload` and `getSignedUrl` (AWS SDK,
  `@leyyo/bucket-s3/sdk`), `gcs` (`@google-cloud/storage`, `@leyyo/bucket-gcs/sdk`), `azure` and
  `azureIdentity` (`@azure/storage-blob`, `@azure/identity`, `@leyyo/bucket-azure/sdk`). A driver
  loads its library when its bucket opens (`await import(...)`, types with `import type`); the S3
  vendors import its types from `@leyyo/bucket-s3/sdk`. The file system driver uses only Node.js.
  `@leyyo/bucket-gridfs` installs no library: the MongoDB driver is the `mongodb` that
  `@leyyo/document-mongodb` (a peer, with `@leyyo/document`) re-exports from its `/sdk` entry
  (`@leyyo/document-mongodb/sdk`).
- A bucket is `outbound` (`static direction`): `BucketHost` reads every config at start but opens
  only the eager connections (`eager`, `BUCKET_{DRIVER}_EAGER`, `BUCKET_EAGER`, which wins; the
  memory bucket is eager by default, `defaultEager`) and those with `shouldCreate`; any other
  opens on its first call (`connection.ensureOpen()` in the base). A connection of the `request`
  scope never opens at start (`_isEager()`); `eager: true` or `shouldCreate: true` with it is
  refused in `_checkScope()`.
- Buckets are data sources (the leyyo `dsr` rule): a driver `Bucket{Driver}` extends `BucketBase`,
  its setup `BucketSetup` (`.configure(...)`, `.native(...)`, `.attach()`); its config
  `Bucket{Driver}Config` (`BUCKET_{DRIVER}_*`, extending `BucketCommonConfig`) is on demand. A
  driver reads its options when it opens, never in its constructor.
- `@leyyo/bucket-s3` is the generic S3 driver; every S3 vendor has a package of its own built on it
  (`BucketAws`, `BucketMinio`, ...), with its own config and keys and no fallback (`dsr.5.7`). A
  vendor overrides `preset`, `hasConditionalPut` and `isEndpointRequired`.
- No package reads environment variables itself: a driver's config is read only when an
  application configures a bucket with it.
- The fields of a config class that say where and as whom a bucket connects (the bucket's name and
  prefix, `shouldCreate`, endpoints, regions, projects, roots, credentials, the link's base URL and
  secret) are `@Sealed()` (`dsr.9.1`): they never change while running; only the link time, the
  request timeout and the chunk size stay open. Each driver's test lists its sealed fields (the S3
  vendors in `s3VendorSuite`).
- There is no `bucket-contracts` and no `bucket-types`.
- Inside this repository packages resolve to their source through the `@leyyo/bucket-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.
  Vitest leaves out the `module` condition: the AWS SDK points it at files Node cannot load.

## Code

The code rules of leyyo/common-mono's `CONTRIBUTING.md` apply here as they are: English, JSDoc on
every export, `.ts` extensions in relative imports, `import type`, full strictness, no `any`,
standard TC39 decorators, `@leyyo/core` imported first.

- Buckets are not providers (`prv.6.1`): a driver extends `Bucket`, its setup `BucketSetup`;
  `.attach()` adds the connection to the pool (`buckets.get(name)`, `@InjectBucket`), and
  `BucketHost` reads their config at start, opens the eager ones and closes them all with the
  lifecycle.
- The base checks keys, metadata, ranges, limits and link times, adds and removes the prefix of
  the connection and measures every call; a driver only talks to its storage, with full keys.
- A driver maps the errors of its library to the error classes of `@leyyo/bucket` in
  `errorClassOf`; a failure it finds itself is thrown as a `BucketReportedError` of the base
  carrying the class (`new BucketReportedError(BucketConflictError)`), which `mapError` turns into
  that class with the connection, the operation and the key. The base also gives `fieldOf`,
  `isNetworkCode`, `etagOf` and `warnOverridden`, so drivers keep no copies of them.
- `BucketHost` registers a non-critical health check per connection (`bucket-<name>`) with
  `healthChecks` of `@leyyo/core`; `@leyyo/app-infra` plugs into it when the application imports
  it, and the package never loads it itself. `bucketMetrics` creates its metrics through
  `metricFactory` of `@leyyo/core` at their first use (`bucket_operations_total{connection, op, result}`,
  `bucket_operation_duration_seconds{connection, op}`), measured in the base for every driver;
  labels never hold a key, a prefix or metadata (`inf.4.3`).
- The base sends the hooks of `buckets.hook(...)` (`docs/hooks.md` of leyyo/common-mono):
  `connect()` calls `sourceHookTool.opened` after a successful open and `close()` calls
  `sourceHookTool.closed`, with the settings and the `.native(...)` the base keeps; drivers, the
  memory one included, only forward a connection's own hooks (below). The hook set is `bucketHooks` in `src/hooks.ts`, not
  exported; `buckets.$testReset()` forgets the hooks too. A driver built on another repo's driver
  gives `shareOf` the root's area (bucket-sftp on legacy-sftp: `legacy`, bucket-gridfs on
  document-mongodb: `document`); it records the shared
  connection, which `opened` sends as `sharedWith`.
- A connection's own hooks: `.hook(...)` of `BucketSetup` collects them into a `HookSet` made for the
  connection, which the factory gets as its fourth argument and the driver passes on to
  `BucketBase`'s constructor after the library (`undefined` without one), as it passes `.native(...)`.
  The base gives it as `own` to `sourceHookTool.opened` and `closed`; `buckets.hook(...)` takes
  `HookAddOptions` (`override`). A new driver forwards `hooks` the same way. The `LegacySftp` that
  bucket-sftp builds for itself gets none of the bucket's own hooks: its events go to the defaults
  (every data source, the legacy area).
- Every package registers itself with `packageGuard` in `src/leyyo/guard.ts`, the first import of its
  `index.ts`.
- Error texts live in `workspaces/base/src/assets/i18n/en.json` (the leyyo `txt` rule); a test
  checks them.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[bucket-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert`
  (`import { strict as assert } from 'node:assert'`), and `testMatch` of `@leyyo/core/testing`
  where it has no form (`same`, `like`, `error`, `anyOf`, `text`, `someOf`). Never Vitest's
  `expect`; ESLint asks for `test` and for an assertion in every test.
- Test runs are quiet: console output shows only for failing tests.
- The memory bucket of `@leyyo/bucket/testing` (`BucketMemory`, `prv.6.8`) and the file system
  driver (in a temporary folder) run the shared suite always, without a server.
- A suite gated on a server's keys names what it runs against with `vitestKit.useRealRun(...)` of
  `@leyyo/test` (a vendor on the S3 driver in `realRun` of its `s3VendorSuite` target). A full run
  with the server keys and `LEYYO_REAL_RUNS=1` (`LEYYO_REAL_RUNS=1 npm test`) records it in
  `docs/real-runs.json`; never record with a filter (`-t`, one file), and never write a line by
  hand.
- Every other driver runs the shared suite of `@leyyo/bucket-testing` (`bucketSuite`) when its own
  keys are set (`dsr.7.1`) and is skipped otherwise; each also has tests without a server (setup,
  config and error mapping). The values are in the "Env" blocks of the leyyo catalog
  (`docker-compose/test-containers/README.md` of leyyo/docker-compose; start a container with
  `docker compose -f ~/projects/leyyo/docker-compose/test-containers/compose.yaml --profile <name> up -d`); a storage
  that differs in a way the driver cannot change skips a test with `gaps`, keyed by the test's id
  (`'bucket-t47'`), and a reason; a gap that names no test of the suite fails the file at collection:
  | Keys                                                                                                                                             | Local container   |
  | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
  | `BUCKET_S3_ENDPOINT`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_NAME`                                                                            | `ly-minio`        |
  | `BUCKET_MINIO_*` (the same keys)                                                                                                                 | `ly-minio`        |
  | `BUCKET_SEAWEEDFS_*`                                                                                                                             | `ly-seaweedfs`    |
  | `BUCKET_GARAGE_*` (with `_REGION=garage`)                                                                                                        | `ly-garage`       |
  | `BUCKET_CEPH_*` (the endpoint by IP)                                                                                                             | `ly-ceph` (amd64) |
  | `BUCKET_AWS_NAME`, `_REGION`, credentials of the SDK's chain                                                                                     | none              |
  | `BUCKET_R2_*`, `BUCKET_B2_*`, `BUCKET_WASABI_*`, `BUCKET_SPACES_*`                                                                               | none (an account) |
  | `BUCKET_GCS_API_ENDPOINT`, `_PROJECT_ID`, `_NAME`                                                                                                | `ly-fake-gcs`     |
  | `BUCKET_AZURE_CONNECTION_STRING`, `_NAME`                                                                                                        | `ly-azurite`      |
  | `BUCKET_GRIDFS_URL`, `_DATABASE` (the keys but the URL and the password fall back to `DOCUMENT_MONGODB_*`)                                       | `ly-mongo`        |
  | `BUCKET_SFTP_HOST`, `_PORT`, `_USER`, `_PASSWORD`, `_HOST_FINGERPRINT`, `_ROOT`, `_NAME` (the keys but the secrets fall back to `LEGACY_SFTP_*`) | `ly-openssh`      |
- The contract of every data source area (pool, setup, host, attach guard, optional connections,
  closed and dropped connections, health checks, hooks, metrics) runs from `dataSourceContractSuite` of `@leyyo/test/vitest` in
  `workspaces/base/test/contract.test.ts`, through the fake bucket; the guard tests of every
  package are `guardSuite(...)`. Config sources, thrown errors, waits and the keys of a server
  suite come from `testTool` of `@leyyo/core/testing`, temporary folders from `tempFolder` of
  `@leyyo/test`.
- The suite works under a prefix of its own and deletes what it wrote, so a shared bucket is fine.
  It creates the bucket when it is missing.
- The link tests need something that answers a link: the file system test answers it like an
  application route, S3 and Azure send it with `fetch`. GCS signs only with a service account key,
  so its link tests run only with `GOOGLE_APPLICATION_CREDENTIALS`. fake-gcs-server ignores
  `ifGenerationMatch` on a copy; the driver checks the target first, so the suite passes there.
- A bench (`bench/*.bench.ts`, `vitest bench --run`, the leyyo `tst.3` rule) is not a test: it is
  typed and linted, never part of `npm run check`, and calls no `$test` method. `npm run bench`
  runs them; `workspaces/fs/bench/multipart.bench.ts` measures `putPart`, `completeMultipart` and
  a `put` of bytes on a folder bucket in its own process (time, processor time of every thread and
  of the main thread, the longest delay of the event loop), and a text that quotes its numbers
  names the machine, the Node.js version, the load and the date.
- Run the server suites one at a time when the Docker machine is busy; a slow container fails the
  `beforeAll` hook after 10 seconds.
- The S3 suite has run on MinIO, Garage, SeaweedFS and Ceph RGW:
  | `S3_VENDOR` | Local container   | Setup                                                                                              |
  | ----------- | ----------------- | -------------------------------------------------------------------------------------------------- |
  | `garage`    | `ly-garage`       | `layout assign`, `layout apply`, `key import`, `bucket create`, `bucket allow`; `S3_REGION=garage` |
  | `seaweedfs` | `ly-seaweedfs`    | none; bucket-t47 is a gap there (it sniffs `application/octet-stream`, see the s3 README)          |
  | `ceph`      | `ly-ceph` (amd64) | `CEPH_DEMO_ACCESS_KEY`, `CEPH_DEMO_SECRET_KEY`; the URL by IP (`127.0.0.1`), not `localhost`       |

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of each package it changes and leaves the others as they are. Stage the files (`git add`), then `leyyo commit "<message>"` raises the build number of the changed packages when needed (`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook (`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves the version of a package that did not change.
