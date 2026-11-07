# Design

Object storage for the Node.js services of the Leyyo platform: one API for objects and signed
links over AWS S3 and the S3-compatible storages, Google Cloud Storage, Azure Blob Storage and a
folder of the file system, in the same shape as the other leyyo connection kinds (graphdb,
document, widecolumn).

## Connections

- A connection is named and set up the same way for every driver:
  `S3Bucket.create('avatars').bucket({ name, prefix, shouldCreate, linkTtlSeconds, requestTimeoutMs }).s3({ ... }).attach()`.
  `.bucket(...)` is shared; the driver's own method (`.s3`, `.gcs`, `.azure`, `.fs`) takes the
  library's options as they are.
- `.attach()` puts it into the pool (`buckets.get(name)`, `buckets.get(S3Bucket, name)`,
  `@InjectBucket`); without a name it is `default`. A second connection of a name is a developer
  error.
- `BucketHost` joins the lifecycle when the package is imported: every attached connection opens
  at bootstrap (and fails the start when its bucket is missing, unless `shouldCreate`) and closes
  at shutdown. A setup never attached is a developer error at bootstrap.
- Buckets are not providers (`prv.6.1`): an application names its connections and may have
  several of several drivers.

## Keys and the prefix

- A key is a path: not empty, at most 1024 bytes, no leading or trailing `/`, no empty, `.` or
  `..` segment, no `\` and no control characters. The same rule on every storage, so an
  application can move between them.
- `prefix` is a folder inside the bucket: every key is written under it and comes back without
  it, so tenants or services can share one bucket. Lists, links and errors show keys without it.

## Objects

| Call                                         | What it does                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| `put(key, body, options?)`                   | writes text, bytes or a stream; media type, disposition, cache, metadata |
| `get(key, { range? })`                       | `{ info, body }`, the body a stream; a range reads only those bytes      |
| `read(key)`                                  | the whole object as bytes                                                |
| `stat(key)`, `exists(key)`                   | what the storage knows of it; whether it exists                          |
| `list({ prefix, delimiter, limit, cursor })` | a page in key order, groups under the delimiter, a cursor                |
| `copy(from, to, options?)`                   | inside the bucket, with the media type and metadata                      |
| `delete(key)`, `deleteMany`                  | a missing object is not an error                                         |
| `signUrl(key, options?)`                     | a link that reads (`get`) or writes (`put`) one object until it expires  |
| `ping()`                                     | the health check: the bucket exists                                      |
| `native`                                     | the library's client, for everything else                                |

- Metadata names are lowercase letters, digits and `_`, starting with a letter; values are
  printable ASCII, 2 KB in all. That is what every storage keeps unchanged (S3 lowercases names,
  Azure needs C# identifiers).
- `canOverwrite: false` makes `put` and `copy` fail with `BucketConflictError` when the target
  exists. It is atomic where the storage keeps a condition for it (S3 `If-None-Match: *` on `put`
  for AWS, MinIO, SeaweedFS and R2; GCS `ifGenerationMatch: 0`; Azure `If-None-Match: *`).
  Elsewhere the driver checks the target first, so two writes at the same moment may both win:
  the S3 `copy`, and `put` on the S3 vendors that ignore the condition (Garage) or are not known
  to keep it (Ceph, B2, Wasabi, Spaces). It is not allowed with a stream (the S3 multipart upload
  has no condition).
- `size` is always the whole object's, also for a range. Entity tags come without quotes.
- `limit` is 1 to 1000 (1000 by default); a value outside is corrected, not refused (`pag.2.7`).

## Links

- A link lets its holder read or write one object without credentials, 1 second to 7 days
  (`linkTtlSeconds`, 3600 by default). The object need not exist when it is signed.
- S3: presigned URLs (SigV4). GCS: V4 signed URLs, which need a service account key. Azure: SAS,
  with the account key or a user delegation key; an upload needs `x-ms-blob-type: BlockBlob`.
- The file system driver has no server of its own: `.fs({ link: { baseUrl, secret } })` signs
  links with HMAC to the application's route, which checks them with `checkLink` and answers
  with `get` or `put`. Without `link`, `hasLinks` is `false` and `signUrl` a developer error.

## Errors

Every library error comes out as one of these classes, with `bucket`, `op` and (where there is
one) `key` in the params and the original as the cause:

| Class                       | Status | When                                                           |
| --------------------------- | ------ | -------------------------------------------------------------- |
| `BucketUnavailableError`    | 503    | unreachable, throttled, timed out, or the connection is closed |
| `BucketAuthenticationError` | 503    | credentials, signature or permission refused                   |
| `BucketNotFoundError`       | 503    | the bucket (container, folder) itself is missing               |
| `BucketObjectNotFoundError` | 404    | no object of the key                                           |
| `BucketConflictError`       | 409    | the key exists and `canOverwrite` is `false`                   |
| `BucketRangeError`          | 416    | the range starts after the end                                 |
| `BucketInputError`          | 400    | a key, metadata or another value is wrong; `field` names it    |
| `BucketStorageError`        | 500    | anything else                                                  |

A missing bucket is the setup's fault, not the caller's, so it is 503 and not 404. Mistakes in
the code (an unknown option, a stream with `canOverwrite: false`, links without `.fs({ link })`)
are developer errors.

## Drivers

| Driver  | Library                 | Notes                                                                       |
| ------- | ----------------------- | --------------------------------------------------------------------------- |
| `fs`    | Node.js                 | a folder on a disk or NFS; atomic writes through a temp folder              |
| `s3`    | AWS SDK v3              | `.vendor(...)`: aws, minio, ceph, garage, seaweedfs, r2, b2, wasabi, spaces |
| `gcs`   | `@google-cloud/storage` | default credentials chain without options                                   |
| `azure` | `@azure/storage-blob`   | connection string, or `url` with `DefaultAzureCredential`                   |

The S3 vendors are presets, not packages: path-style addresses, the region the storage expects,
and checksums only where required (the SDK's default CRC32 checksums break several
S3-compatible storages). `.s3(...)` wins over the preset.

## Health and metrics

With `@leyyo/app-infra` imported, every connection gets a non-critical health check
`bucket-<name>` and the operations are measured: `bucket_operations_total{connection, op, result}`
and `bucket_operation_duration_seconds{connection, op}`. `op` is `connect`, `put`, `get`, `stat`,
`list`, `copy`, `delete`, `sign` or `ping`; `result` is `ok`, `not-found`, `conflict` or `error`.
No key, prefix or metadata in a label.

## Testing

`@leyyo/bucket/testing` has `MemoryBucket` for tests of code that uses a bucket, and
`bucketSuite`, the behaviour every driver passes; the memory bucket passes it too.
