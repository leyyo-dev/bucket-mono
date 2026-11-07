# Contributing

Leyyo monorepo of object storages (the leyyo `mon` rules). The base package `@leyyo/bucket` lives
in `workspaces/base`; every driver is `@leyyo/bucket-{role}` in `workspaces/{role}`. The root
`workspaces` field lists them in build order. The design and its decisions are in
`docs/design.md`, the later phases in `docs/todo.md`; `workspaces.md` lists the drivers. The
developer tools (version, commit, publish, banner) come from the global leyyo CLI
(`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests. `@leyyo/app-infra` (health and
  metrics) and `vitest` (the shared suite) are optional peers of the base.
- `@leyyo/bucket` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only and re-exported from it: `s3`,
  `Upload` and `getSignedUrl` (AWS SDK), `gcs` (`@google-cloud/storage`), `azure` and
  `azureIdentity` (`@azure/storage-blob`, `@azure/identity`). The file system driver uses only
  Node.js.
- One S3 driver serves AWS and every S3-compatible storage; `.vendor(...)` picks the preset.
  There is no package per vendor.
- No package reads environment variables; the application passes the options.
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
  `BucketHost` opens and closes them with the lifecycle.
- The base checks keys, metadata, ranges, limits and link times, adds and removes the prefix of
  the connection and measures every call; a driver only talks to its storage, with full keys.
- A driver maps the errors of its library to the error classes of `@leyyo/bucket` in
  `errorClassOf`; a failure it finds itself is thrown as a private `…Failure` carrying the class.
- When the application has imported `@leyyo/app-infra`, `BucketHost` registers a non-critical
  health check per connection (`bucket-<name>`); the package never loads it itself. The host also
  attaches `bucketMetrics` (`bucket_operations_total{connection, op, result}`,
  `bucket_operation_duration_seconds{connection, op}`), measured in the base for every driver;
  labels never hold a key, a prefix or metadata (`inf.4.3`).
- Every package registers itself with `packageGuard` in `src/guard.ts`, the first import of its
  `index.ts`.
- Error texts live in `workspaces/base/src/assets/i18n/en.json` (the leyyo `txt` rule); a test
  checks them.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, with hierarchical ids.
- Test runs are quiet: console output shows only for failing tests.
- The memory bucket of `@leyyo/bucket/testing` (`MemoryBucket`, `prv.6.8`) and the file system
  driver (in a temporary folder) run the shared suite always, without a server.
- Every other driver runs the shared suite of `@leyyo/bucket/testing` (`bucketSuite`) when its
  variable is set and is skipped otherwise; each also has tests without a server (setup and error
  mapping):
  | Variable                          | Form                                                    | Local container                           |
  | --------------------------------- | ------------------------------------------------------- | ----------------------------------------- |
  | `S3_URL`, `S3_VENDOR`             | `http://key:secret@host:9000/bucket`, `minio` (default) | `quay.io/minio/minio`                     |
  | `GCS_URL`                         | `http://localhost:4443/bucket` (an emulator) or a URL   | `fsouza/fake-gcs-server` (`-scheme http`) |
  | `AZURE_STORAGE_CONNECTION_STRING` | a connection string; `AZURE_CONTAINER` (`leyyo-test`)   | `mcr.microsoft.com/azure-storage/azurite` |
- The suite works under a prefix of its own and deletes what it wrote, so a shared bucket is fine.
  It creates the bucket when it is missing.
- The link tests need something that answers a link: the file system test answers it like an
  application route, S3 and Azure send it with `fetch`. GCS signs only with a service account key,
  so its link tests run only with `GOOGLE_APPLICATION_CREDENTIALS`. fake-gcs-server ignores
  `ifGenerationMatch` on a copy; the driver checks the target first, so the suite passes there.
- Run the server suites one at a time when the Docker machine is busy; a slow container fails the
  `beforeAll` hook after 10 seconds.
- The S3 suite has run on MinIO, Garage, SeaweedFS and Ceph RGW:
  | `S3_VENDOR` | Local container                                          | Setup                                                                                              |
  | ----------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
  | `garage`    | `dxflrs/garage:v2.1.0` with a `garage.toml`              | `layout assign`, `layout apply`, `key import`, `bucket create`, `bucket allow`; `S3_REGION=garage` |
  | `seaweedfs` | `chrislusf/seaweedfs server -s3 -s3.config=<identities>` | none; [3.1.3] fails there (it sniffs `application/octet-stream`, see the s3 README)                |
  | `ceph`      | `quay.io/ceph/demo` (amd64, `DEMO_DAEMONS=osd,rgw`)      | `CEPH_DEMO_ACCESS_KEY`, `CEPH_DEMO_SECRET_KEY`; the URL by IP (`127.0.0.1`), not `localhost`       |

## Before committing

`npm run check` must pass. Every commit raises the version, the same in every workspace:
`leyyo commit "<message>"` raises the build number when needed. The pre-commit hook
(`leyyo guard`) refuses a commit whose version is not greater than the one in `HEAD`.
