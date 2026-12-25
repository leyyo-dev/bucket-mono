# Design

Object storage for the Node.js services of the Leyyo platform: one API for objects and signed
links over AWS S3 and the S3-compatible storages, Google Cloud Storage, Azure Blob Storage, a
folder of the file system and MongoDB GridFS, in the same shape as the other leyyo connection kinds (graphdb,
document, widecolumn).

## Connections

- A connection is named and set up the same way for every driver, by the leyyo `dsr` rule:
  `BucketMinio.create('avatars').configure({ name, endpoint, accessKeyId, secretAccessKey, prefix }).attach()`,
  or `.configure(BUCKET_MINIO_CONFIG)` to read `BUCKET_MINIO_AVATARS_*` at bootstrap. The options
  every driver shares (`name`, `prefix`, `shouldCreate`, `eager`, `linkTtlSeconds`, `requestTimeoutMs`) are
  fields of every driver's options and config (`BucketCommonConfig`); `.native(...)` takes the
  library's own options.
- `.attach()` puts it into the pool (`buckets.get(name)`, `buckets.get(BucketMinio, name)`,
  `@InjectBucket`); without a name it is `main`. A second connection of a name is a developer
  error. The options are read and checked at bootstrap, whether the connection opens then or not.
- `BucketHost` joins the lifecycle when the package is imported. A bucket is `outbound`, so an
  attached connection opens on its first call (its driver loads its SDK then; concurrent first
  calls share one open) and its health check is `UP` (idle) until then. It opens at bootstrap when
  it has `shouldCreate`, or when it is eager: `BUCKET_EAGER` (`BucketConfig`), else its own `eager`
  (`.configure({ eager })` or `BUCKET_{DRIVER}_EAGER`), else the driver's default (off; on for the
  memory bucket). An open fails when its bucket is missing, unless `shouldCreate`: an eager
  connection fails the start, any other its first call. A connection of the `request` scope never
  opens at bootstrap; `shouldCreate` with it is the developer error `leyyo.bucket.create-request`.
  A first open that fails costs that call: a required connection tries again on its next call, an optional one is marked down and opened
  again in the background. Every connection closes at shutdown. The
  SDKs come from the drivers' `/sdk` entries, never their main ones. A setup left without `.attach()` is attached at the start.
- Buckets are not providers (`prv.6.1`): an application names its connections and may have
  several of several drivers.
- A connection attached after `BucketHost.connect` ran (2026-12-23, record-39 of leyyo/common-mono;
  decided by proposal, by the session that works the todo, not by the user yet; the same design as
  `CacheHost` of cache-mono and `SearchHost` of search-mono): the host takes in what is attached
  late, instead of the application declaring `before: [BucketHost]` on its hook (which works, and
  stays allowed). Before, such a bucket was never registered with `connections`, had no health
  check, was never opened when eager, and its first call failed. The pool tells the host of every
  attach through its own watch, `buckets.$leyyo.watch` (`createAttachWatch` of `@leyyo/core`
  2.0.269, the floor of the base since; the host watches from the moment it took its list until
  its shutdown hook). The host registers it with `connections` in the attach itself, so its first
  call opens it whichever hook uses it first, and gives it its health check; reading its options
  and `connections.start` (the open of an eager one, or of one with `shouldCreate`) run in the
  background. `BucketHost.connectLate`, a hook of `ready` and of `verify` (after every ready
  hook), waits for them and throws the first failure, so a wrong option or an eager required one
  that cannot open fails the start with its own error. After `verify` nothing waits: the failure
  is logged as an error (`a bucket attached after the start failed`) and the call fails with it;
  the next one tries again. The shutdown hook closes everything attached, late ones included, and
  ends the watch: one attached after it is not opened (bucket-t336 … bucket-t338). Not covered: a
  host that is itself first loaded inside a hook (a plain `import()` with no static import of
  `@leyyo/bucket` anywhere) has no bootstrap hook in that start, so nothing watches.

## Keys and the prefix

- A key is a path: not empty, at most 1024 bytes, no leading or trailing `/`, no empty, `.` or
  `..` segment, no `\` and no control characters. The same rule on every storage, so an
  application can move between them.
- `prefix` is a folder inside the bucket: every key is written under it and comes back without
  it, so tenants or services can share one bucket. Lists, links and errors show keys without it.

## Objects

| Call                                                               | What it does                                                                                            |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `put(key, body, options?)`                                         | writes text, bytes or a stream (web, async iterable, Node.js); media type, disposition, cache, metadata |
| `get(key, { range? })`                                             | `{ info, body, nodeStream() }`, the body a web stream; a range reads only those bytes                   |
| `read(key, { maxBytes? })`                                         | the whole object as bytes, 64 MiB at most by default                                                    |
| `stat(key)`, `exists(key)`                                         | what the storage knows of it; whether it exists                                                         |
| `list({ prefix, delimiter, limit, cursor })`                       | a page in key order, groups under the delimiter, a cursor                                               |
| `copy(from, to, options?)`                                         | inside the bucket, with the media type and metadata                                                     |
| `delete(key)`, `deleteMany`                                        | a missing object is not an error                                                                        |
| `signUrl(key, options?)`                                           | a link that reads (`get`) or writes (`put`) one object until it expires                                 |
| `ping()`                                                           | the health check: the bucket exists                                                                     |
| `startMultipart`, `putPart`, `completeMultipart`, `abortMultipart` | an object written in parts, from any process (see "Multipart uploads")                                  |
| `native`                                                           | the library's client, for everything else                                                               |

- Metadata names are lowercase letters, digits and `_`, starting with a letter; values are
  printable ASCII, 2 KB in all. That is what every storage keeps unchanged (S3 lowercases names,
  Azure needs C# identifiers).
- `canOverwrite: false` makes `put` and `copy` fail with `BucketConflictError` when the target
  exists. It is atomic where the storage keeps a condition for it (S3 `If-None-Match: *` on `put`
  for AWS, MinIO, SeaweedFS and R2; GCS `ifGenerationMatch: 0`; Azure `If-None-Match: *`).
  Elsewhere the driver checks the target first, so two writes at the same moment may both win:
  the S3 `copy`, `put` on the S3 vendors that ignore the condition (Garage) or are not known
  to keep it (Ceph, B2, Wasabi, Spaces), and GridFS (which also checks after the write). It is not allowed with a stream (the S3 multipart upload
  has no condition).
- A download whose reader takes no bytes for `downloadIdleTimeoutMs` (60 seconds by default, `0`
  none) fails with `BucketTimeoutError` and gives back its connection, file or cursor (2026-11-16);
  the storage side stays `requestTimeoutMs`, which fails a transfer only where the storage stalls.
- `size` is always the whole object's, also for a range. Entity tags come without quotes.
- `limit` is 1 to 1000 (1000 by default); a value outside is corrected, not refused (`pag.2.7`).

## Links

- A link lets its holder read or write one object without credentials, 1 second to 7 days
  (`linkTtlSeconds`, 3600 by default). The object need not exist when it is signed.
- A link never lets its holder choose what a browser does with the object (stored XSS through an
  uploaded HTML or SVG file): a `put` link binds the media type (`application/octet-stream` when
  none is given; Azure's SAS cannot bind it, so there the `get` side is the guard), and a `get`
  link answers with `Content-Disposition: attachment` unless the caller asks for another one. The
  file system driver's `checkLink` also gives the route `X-Content-Type-Options: nosniff`; the
  storages' signed URLs cannot add that header.
- S3: presigned URLs (SigV4). GCS: V4 signed URLs, which need a service account key. Azure: SAS,
  with the account key or a user delegation key; an upload needs `x-ms-blob-type: BlockBlob`.
- The file system driver has no server of its own: its `link` option (`BUCKET_FS_LINK_BASE_URL`,
  `_SECRET`) signs
  links with HMAC (over the full key, the connection's prefix included, and the route's path, so a
  link of one tenant never opens another that shares the secret) to the application's route, which checks them with `checkLink` and answers
  with `get` or `put`. Without `link`, `hasLinks` is `false` and `signUrl` a developer error.
- GridFS has no links: `hasLinks` is always `false`, downloads go through the service.
- Size (2026-11-27): a `put` link binds the exact size of the upload with `contentLengthBytes`,
  so a direct upload cannot write more than its holder declared. Exact, not a maximum: every
  driver with links but Azure binds an exact size on a `PUT` URL, while a maximum needs a POST form
  policy on S3 (`content-length-range`), a link of another shape (a URL and form fields); GCS and
  the file system driver could take a maximum, S3 not, so it is left until a caller needs it. S3
  signs `Content-Length` (MinIO, Garage and SeaweedFS refuse another size, checked on their
  containers; AWS checks every signed header), GCS signs `x-goog-content-length-range: <n>,<n>`
  (the uploader sends it), the file system and SFTP drivers sign it into the HMAC (a line of its own
  only when bound, so links signed before keep their signature) and `checkLink` takes the
  request's `Content-Length`. A SAS signs no request header, so Azure cannot: `canBindSize` is
  `false` and `signUrl` refuses the option (`leyyo.bucket.no-size-binding`) rather than sign a link
  that does not keep it.

## Multipart uploads

Added 2026-11-28 for the native parts of `@leyyo/file-chunked` (file-1 of leyyo/common-mono):
an object written part by part, where each part may come from another process, and that appears
only when the parts are put together.

- `startMultipart(key, options?)` gives `{ key, uploadId }`, plain text a caller keeps (a row of
  its store) to go on from any pod; the options are `put`'s but `canOverwrite` (a completion always
  writes the key). `putPart(upload, partNumber, bytes)` gives `{ partNumber, etag, sizeBytes }`;
  writing a number again replaces it, and no driver reads `bytes` after the call settles, so a
  caller fills one buffer again for its next part (2026-12-23, bucket-t339).
  `completeMultipart(upload, parts)` puts the parts together in
  the order of their numbers; `abortMultipart(upload)` removes them, and an upload that is gone is
  not an error.
- `hasMultipart` says whether the driver has them; the base refuses every call on a driver without
  (`leyyo.bucket.no-multipart`, a developer error), so a caller checks it and falls back to `put`
  with a stream. `partLimits` gives `{ minPartBytes, maxPartBytes, maxParts }`; S3's (5 MiB, 5 GiB, 10000) by default.
- The base checks what every storage would refuse, before the call: a part number from 1 to
  `maxParts`, bytes from 1 to `maxPartBytes`, a non-empty upload id, and on completion at least one
  part, numbers in rising order, each part but the last at least `minPartBytes`
  (`BucketInputError`, `field` `partNumber`, `bytes`, `uploadId` or `parts`). A part the storage
  does not have (never written, or the entity tag of another write) is `BucketInputError` with
  `reason: 'unknown-part'`; an upload that is gone (completed, aborted) is
  `BucketObjectNotFoundError`. Every call is measured as the `multipart` operation.
- By driver:
  | Driver             | How                                                                                                          |
  | ------------------ | ------------------------------------------------------------------------------------------------------------ |
  | S3 and its vendors | `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`; S3's limits        |
  | Azure              | blocks (`Put Block`, `Put Block List`) on a blob of the upload, copied to the key; 1 byte to 4000 MiB, 50000 |
  | File system, SFTP  | emulated: parts in `.leyyo-tmp`, written as one object at the completion; S3's limits                        |
  | Memory             | parts in memory; S3's limits                                                                                 |
  | GCS                | part objects composed at the completion (`compose`, 32 at a time, chained); 1 byte to 5 TiB, 10000           |
  | GridFS             | none yet (`hasMultipart` is `false`)                                                                         |
- Azure has no upload of its own, and the uncommitted blocks of a blob belong to every writer of it
  (a commit or a `put` drops the blocks of the others, and block ids of two lengths are refused), so
  since 2026-12-25 an upload is the folder `.leyyo-parts/<uuid>/` under the prefix, as on GCS:
  `upload.json` (the key and the headers) and `data`, which takes the blocks. The completion commits
  `data`, copies it to the key on the storage and deletes the folder; an abort deletes it (an empty
  blob written over `data` drops its uncommitted blocks). Before, the blocks went to the target blob
  and the upload id carried the headers, which a client holding the id could change (bucket-t377,
  bucket-t378).
- Ceph (todo bucket-330, 2026-12-23): the Ceph Object Gateway answers `NoSuchUpload` (404) for
  a part or an abort of an upload that is gone, but the completion of an aborted upload with a 500
  `InternalError`, "This multipart completion is already in progress": the answer it also gives
  while another completion holds the upload (seen on ly-ceph; bucket-t300 got `BucketStorageError`).
  The S3 driver therefore asks `ListParts` after a completion that failed with `InternalError`: a
  404 (`NoSuchUpload`; `NoSuchKey` on Ceph) is an upload that is gone, `BucketObjectNotFoundError`;
  any other answer leaves the failure as it came (`BucketStorageError`). It is in the S3 driver,
  not in `BucketCeph`, so the generic driver on a Ceph endpoint has it too; a storage that answers
  `NoSuchUpload` at once never reaches the second call (bucket-t331). The agent's decision.
- GCS (2026-11-28, the user's choice of composing over resumable sessions): a resumable session
  takes its bytes only in order and in multiples of 256 KiB, which breaks "parts in any order", so
  each part is an object of its own, composed at the completion. An upload is the folder
  `.leyyo-parts/<uuid>/` under the prefix of the connection: `upload.json` (the key and the
  headers; its absence is an upload that is gone) and a part object `<number>-<tag>` per part, the
  tag being the entity tag (the MD5 in hex until 2026-12-23, `bucketDigest.tagOf` since). The completion lists the folder (a part missing or of another
  size is `unknown-part`), composes the parts in the order of their numbers, 32 at a time, each step
  into a `step-<n>` object the next one starts with, the last into the key with the headers (the
  compose request is sent by the driver: the library's `combine` sends only the media type), then
  deletes the folder, `upload.json` first. An abort deletes the folder. The folder is never listed
  (`list` filters it). Compose has no smallest part and sets no limit on the components of an
  object (an object is at most 5 TiB); 10000 parts keep a completion at 323 compose calls. An
  upload never completed nor aborted keeps its parts: a lifecycle rule of the bucket
  (`matchesPrefix: ['.leyyo-parts/']`, an age of some days) removes them. fake-gcs-server
  (ly-fake-gcs) composes, with the headers of the destination, so the suite runs on it.
- R2 takes parts of one size but the last; a caller that writes parts of different sizes sees
  R2 refuse the completion.

## Errors

Every library error comes out as one of these classes, with `bucket`, `op` and (where there is
one) `key` in the params and the original as the cause:

| Class                       | Status | When                                                                                  |
| --------------------------- | ------ | ------------------------------------------------------------------------------------- |
| `BucketUnavailableError`    | 503    | unreachable, or the connection is closed; the only class that marks a connection down |
| `BucketTimeoutError`        | 504    | one request did not finish in time                                                    |
| `BucketQuotaError`          | 429    | the storage throttled the request (`SlowDown`, `ServerBusy`, a 429)                   |
| `BucketAuthenticationError` | 500    | credentials, signature or permission refused                                          |
| `BucketNotFoundError`       | 500    | the bucket (container, folder) itself is missing                                      |
| `BucketObjectNotFoundError` | 404    | no object of the key                                                                  |
| `BucketConflictError`       | 409    | the key exists and `canOverwrite` is `false`                                          |
| `BucketRangeError`          | 416    | the range starts after the end                                                        |
| `BucketInputError`          | 400    | a key, metadata or another value is wrong; `field` names it                           |
| `BucketObjectTooLargeError` | 413    | `read` met an object larger than its `maxBytes`                                       |
| `BucketFullError`           | 507    | the storage has no room left (`ENOSPC`, `EDQUOT`); the connection stays up            |
| `BucketStorageError`        | 500    | anything else                                                                         |

A missing bucket is the setup's fault, not the caller's, so it is 500 and not 404; like refused
credentials it never marks the connection down (2026-11-14), only `BucketUnavailableError` does.
Throttling is `BucketQuotaError`, a 429, never a 504 or a 503 (the user's decision of 2026-11-15,
for every leyyo package; before, it was `BucketTimeoutError`): S3's `SlowDown` (and MinIO's
`SlowDownRead` / `SlowDownWrite`, `Throttling`, `ThrottlingException`,
`TooManyRequestsException`), Azure's `ServerBusy`, GCS's `rateLimitExceeded` and
`userRateLimitExceeded` and a 429 of any of them. Like a timeout, it fails that call only. Mistakes in
the code (an unknown option, a stream with `canOverwrite: false`, links without the `link` option of the file system driver)
are developer errors.

The socket codes that mean "the server cannot be reached" (`BucketUnavailableError`) come from
`networkErrors.codes` of `@leyyo/core` (2.0.3), the one table of leyyo: the base's `isNetworkCode`
and the SFTP driver read it, with no copy of their own (2026-11-16).

## Drivers

| Driver   | Library                   | Notes                                                                                  |
| -------- | ------------------------- | -------------------------------------------------------------------------------------- |
| `fs`     | Node.js                   | a mounted folder; objects at SHA-1 paths, metadata by key                              |
| `sftp`   | `@leyyo/legacy-sftp`      | the layout of `fs` on an SFTP server, through legacy-sftp                              |
| `s3`     | AWS SDK v3                | the generic S3 driver; each vendor has its own package built on it                     |
| `gcs`    | `@google-cloud/storage`   | `credentialsJson` or impersonation of `@leyyo/cloud-gcp`, else the default chain       |
| `azure`  | `@azure/storage-blob`     | connection string, or `url` with a SAS or the Entra ID options of `@leyyo/cloud-azure` |
| `gridfs` | `@leyyo/document-mongodb` | MongoDB `GridFSBucket`; no links, no conditional write                                 |

Each S3 vendor is a package of its own (decided 2026-11-08), built on `BucketS3` with its own
config and keys (`dsr.5.7`): `@leyyo/bucket-aws`, `-minio`, `-ceph`, `-garage`, `-seaweedfs`, `-r2`,
`-b2`, `-wasabi`, `-spaces`. A vendor sets its preset (path-style addresses, the region the storage
expects, checksums only where required: the SDK's default CRC32 checksums break several
S3-compatible storages), whether it keeps `If-None-Match: *` and whether it needs an endpoint, and
may get features of its own later. The options win over the preset. Only `@leyyo/bucket-aws` has
the AWS SDK's variables as aliases.

## Health and metrics

Every connection gets a non-critical health check `bucket-<name>` (`healthChecks` of
`@leyyo/core`) and the operations are measured through `metricFactory` of `@leyyo/core`; both reach
the endpoints once the application imports `@leyyo/app-infra`: `bucket_operations_total{connection, op, result}`
and `bucket_operation_duration_seconds{connection, op}`. `op` is `connect`, `put`, `get`, `stat`,
`list`, `copy`, `delete`, `sign` or `ping`; `result` is `ok`, `not-found`, `conflict` or `error`.
No key, prefix or metadata in a label.

## Testing

`@leyyo/bucket/testing` has `BucketMemory` for tests of code that uses a bucket, and
`bucketSuite` (of `@leyyo/bucket-testing`), the behaviour every driver passes; the memory bucket passes it too.

## File system layout (2026-11-08)

The root (`BUCKET_FS_ROOT`) is a folder the platform gives: a Kubernetes PVC (ReadWriteMany for
several pods: NFS, CephFS, EFS, Azure Files), an NFS or SMB mount of a standalone server, a local
disk. The driver never creates it; when the bucket opens and on every `ping` it must exist, be a
directory and take a probe file, and with `requireMount` be a mount point, so a lost mount fails
the open (the start, for an eager bucket) and the health check instead of filling the node's disk.

```text
<root>/
├── <bucket>/<h[0..3]>/<h[3..6]>/<h>-<uuid>  the object; h = SHA-1 hex of the full key
├── .leyyo-meta/<bucket>/<key>.json          key, hash, data file, size, time, etag, headers, metadata
├── .leyyo-intents/<bucket>/<uuid>.json      writes and deletes under way
├── .leyyo-moves/<bucket>/<h>.old|.new       metadata of an old-layout object while it moves
└── .leyyo-tmp/                              writes, renamed into place (same file system: atomic)
```

Bounded leftovers (2026-11-15): every write puts its data under a name of its own and the rename
of the metadata commits it, so a failed or timed-out metadata write never pairs new bytes with an
old size or etag; a delete removes the metadata first. Each write, copy and delete records an
intent naming the data files it may leave behind and settles it at its end (a delete whose intent
cannot be written, on a full disk, moves the metadata itself to the intents, 2026-12-24); the sweep (at connect,
then hourly, 1000 entries a run) settles intents and deletes `.leyyo-tmp` files older than 24 hours
(`sweep.maxAgeMs`, `.intervalMs`, `.limit`; `BUCKET_FS_SWEEP_*`), logging the counts. Objects of
the old layout (`<h>`) are read and replaced as they are. The old layout leaves (2026-11-16): the
sweep makes one pass, within its limit across runs, moving every object of the old layout to a
data file of its own (copy, metadata, `<h>` deleted under an intent; a concurrent write or delete wins) and
then deleting the `<h>` files older than the pass's start less `maxAgeMs`, which no metadata can
point to any more; a clean pass writes `.leyyo-meta/<bucket>/.leyyo-layout` and ends them. The
copy, not a rename, keeps every read whole (a reader holding the old metadata finds `<h>` until
the new metadata is in place, as an overwrite does). The file systems have no compare-and-swap, so the metadata is replaced
only while it is unchanged (2026-11-16): the moved metadata is put aside as
`.leyyo-moves/<bucket>/<h>.new` (one move of a key at a time), the metadata is taken out of place
as `<h>.old` (one atomic rename) and compared, then the new one goes into place, or the taken one
back when it changed, with a rename that never replaces; a write in the meantime stays, and a
delete removes `<h>.new` and `<h>.old` first. Until the marker is there, reads and deletes look at
`<h>.old` while the metadata is away, and the pass puts back what a crashed move left out.

Without an atomic replace (an SFTP server without `posix-rename`) an overwrite is two renames
(2026-12-25): the intent names the metadata file put aside (`.leyyo-tmp/<uuid>.json-old`) before the
first one. Reads look there when the key has no metadata, and settling the intent moves it back
before any data is deleted; the sweep never deletes such a file by its age. The own write whose
answer was lost is known by a random token of the call (`leyyo-write`, S3 and GCS), never by its
content: two writers may store the same bytes.

Objects spread over at most 4096 × 4096 folders whatever the keys look like; the metadata keeps
the key's own path, so `list` walks it in key order by prefix, one folder at a time, and stops
once its page is full: a page holds only its own entries and the folders on the way in memory. A file put into the bucket folder by
other means is not an object. The file operations sit behind `BucketFsFiles`, so another
transport reuses the layout: `@leyyo/bucket-sftp` (`BucketSftp extends BucketFs`, 2026-11-08) runs
it on an SFTP server through `@leyyo/legacy-sftp` of leyyo/legacy-mono (`dsr.5`): `BUCKET_SFTP_*`,
whose keys but the secrets fall back to `LEGACY_SFTP_*`, and an attached `LegacySftp` with the
same parameters is shared (`BucketBase.shareOf`). Replacing a file is atomic through
`posix-rename@openssh.com`; `requireMount` does not apply over SFTP.

## Hooks (2026-11-08)

Following `docs/hooks.md` of leyyo/common-mono: `buckets.hook(...)` takes a hook of the area
(`opened`, `closed`) or a transport (`bucket.opened`, `bucket.closed`); the base sends `opened`
after a successful `connect()` and `closed` from `close()`, through `sourceHookTool` of
`@leyyo/core`, so every driver has them. Secrets of the driver's config go out as HMAC digests;
nothing is built without a hook; a hook never fails the work. `shareOf` takes the root's area
(`legacy` for `@leyyo/bucket-sftp`) and records a shared `LegacySftp`, which `opened` sends as
`sharedWith`.

## GridFS (2026-11-13)

`@leyyo/bucket-gridfs` keeps objects in MongoDB through `GridFSBucket` of the driver, for small
installations that already run MongoDB and want no separate object storage; not as the main
store. It builds on `@leyyo/document-mongodb` of leyyo/document-mono (`dsr.5`): its config is a
fork of `DocumentMongodbConfig` (`BUCKET_GRIDFS_*`, falling back to `DOCUMENT_MONGODB_*` but the
secrets), and an attached `DocumentMongodb` with the same parameters is shared (`shareOf`, area
`document`); otherwise it opens a store of its own outside the document pool. The MongoDB driver
is the one `@leyyo/document-mongodb` re-exports from its `/sdk` entry
(`@leyyo/document-mongodb/sdk`), never a second copy. A shared store that has not opened yet is
opened by the bucket when the bucket opens.

- `name` is the GridFS bucket (`{name}.files`, `{name}.chunks`); it exists when `{name}.files`
  does, and `shouldCreate` creates both collections and GridFS's indexes.
- An object is a file whose `filename` is the full key; media type, headers and user metadata are
  in its `metadata` (`{ contentType, contentDisposition, cacheControl, user }`), its entity tag is
  the file's id. Chunks are 255 KB unless `chunkSizeBytes` says otherwise.
- A write uploads a new revision, then deletes the older ones (by upload time, then id), so a
  reader sees the old or the new object; a newer revision written at the same moment deletes this
  one. `canOverwrite: false` checks before and undoes its own write after when an older revision
  exists. A failed stream aborts the upload, which deletes its chunks.
- `get` reads, `stat` and `list` show the newest revision of a key; `list` reads the file
  documents of the prefix by `filename` with the cursor of `bucketPager` (the last key or group).
- `copy` reads and writes the content again; `delete` removes the file documents first, then the
  chunks, so a reader never finds a file without its content.
- `requestTimeoutMs` is `timeoutMS` of every call (the driver's client-side operation timeout,
  5 minutes by default, `0` none), never of a whole upload or download stream, so a large transfer
  is not cut; a stream fails only where MongoDB stalls for that long (`idleRead`, `idleWrite` of
  the base, on web streams: MongoDB's Node.js streams go through `Readable.toWeb` and
  `Readable.fromWeb`).

## Bodies as web streams (2026-11-28, bucket-21)

- `BucketObject.body` is a web `ReadableStream<Uint8Array>` on every driver and runtime, and
  `nodeStream()` gives it as a Node.js `Readable` (`Readable.fromWeb`, made once and kept, so every
  call gives the same stream). The web stream is the type that `fetch`, `Response` and every runtime
  share; Node.js code is one call away from its `pipe`. Breaking: `object.body.pipe(res)` becomes
  `object.nodeStream().pipe(res)`, `object.body.destroy()` becomes `object.body.cancel()`.
- `BucketBody` of `put` is text, bytes, a web stream, an async iterable of bytes or a Node.js
  `Readable`. Every stream becomes one web stream that reads one chunk of the source for each read of
  the driver (`BodyStream`); a text chunk is written as UTF-8, any other chunk that is not bytes
  fails the `put` with `BucketInputError` (`field: 'body'`) and closes the source. A failed `put`
  closes the source whatever the driver did with the stream.
- The protected contract is on web streams too (third-party drivers change): `readObject` returns a
  `BucketRead` (`{ info, body }`, a web body) and the base adds `nodeStream()`; `BucketWrite.body` is
  a `Uint8Array` or a web stream; `idleRead` and `idleWrite` take web streams. A library's Node.js
  stream crosses with `Readable.toWeb` and `Readable.fromWeb`.
- The guards (`IdleGuard` for `idleRead` and `idleWrite`, `UnreadGuard` for
  `downloadIdleTimeoutMs`) are pull-based `ReadableStream`s over the source with `highWaterMark: 0`,
  not a `TransformStream`: a chunk of the source is read only when the reader asks for one, with no
  buffer in between, so a guard sees whether the reader waits for the storage or the storage's bytes
  wait for the reader. A `TransformStream` queues on both of its sides and reads ahead, so a full
  queue would hide a stalled reader and a slow reader would look like a stalled storage. Cancelling
  or failing a guarded stream cancels its source. The unread timer starts when `get` returns the
  body.
- A `get` is measured when its body ends, fails or is cancelled (`onSettle` of the guard).

## Hashes off the event loop and the copy of a completion (2026-12-23, file-236)

A profile of a chunked upload (8 MiB tus chunks, `ChunkedFiles`, native parts of 5 MiB on
`BucketFs`) found three costs in the file system driver; all three choices below are decided by
proposal (2026-12-23), the agent's.

- **The tag of a part is SHA-256 on the thread pool, not MD5 on the event loop.** `writePart`
  hashed a part with one synchronous MD5: about 7 ms in which no other request of the process ran.
  Node.js has no MD5 on the thread pool, `crypto.subtle.digest('SHA-256')` runs there, and nothing
  needs the MD5: the entity tag of a part is the storage's own text in the contract of
  `@leyyo/bucket` (`BucketPart.etag`, "as the storage gave it"; the suite only asks that a tag of
  another write is refused), the driver sends no checksum anywhere, and the part's tag is only the
  driver's name for the part file. So `bucketDigest.tagOf` gives the first 32 hex characters of the
  SHA-256: the length of an MD5, so the names of the part files, the check of a tag and the etag of
  the object keep their form. What is given up: the tag of a part, and with it the etag of a
  completed object (`<md5 of the parts' tags>-<count>`), is no longer the value S3 would give the
  same bytes in the same parts, only its form (bucket-t323, of 2026-12-13, read that way before).
  Parts on disk from before the change carry their MD5 in their name; a completion never hashes a
  part again, it finds the part file by the tag the caller kept and checks its size, so an upload in
  flight over the update completes with old and new parts mixed (bucket-t340). The tag is not a
  secret and guards nothing: it tells a part from another write of its number.
- **The etag of a plain `put` stays the MD5 of the content**, for bytes and streams alike: callers
  see it, S3 and its vendors give the same for a plain object, and a hash on the thread pool cannot
  be fed piece by piece, so only bytes given whole could have moved to it and the two forms of a
  body would then give two etags for one content. Instead the hash is fed in slices of 512 KiB
  with a turn of the event loop between them (`bucketDigest.update`), and a chunk goes on to the
  file before it is hashed, so it is written while it is hashed. The processor time of the main
  thread is what it was (about 1.5 ms a MiB); what no longer happens is one stretch of it.
- **A completion copies with one buffer.** The parts went through four layers of streams in pieces
  of 64 KiB. The local file operations now have `concat` (optional in `BucketFsFiles`): one buffer
  of 1 MiB, read from a part and written to the temporary file in turn, each open, read, write and
  the close of the target within `requestTimeoutMs` (`within`), stopping at the caller's signal
  between two pieces. The write is the one of a `put` otherwise (`_writeObject` with another fill):
  the intent, the data under a name of its own, the rename, then the metadata as the commit, so
  the object appears whole or not at all and a failed completion leaves the parts (bucket-t343,
  bucket-t344). SFTP has no `concat` and copies through streams as before.
- **Not built: a clone or a rename of the first part.** Renaming a part into the object takes it
  away before the completion has committed, so a completion that fails after it could not be tried
  again, which it can today. `copyFile` with `COPYFILE_FICLONE` keeps the part, but it is one call
  for a whole part (up to 5 GiB) that shows no progress, so a stalled mount could not be told from
  a large part within `requestTimeoutMs`, and it helps one part in N.
- **The siblings.** The same synchronous hash of a whole part was in the GCS driver (the name of a
  part object: now `tagOf`, old parts complete by their name), in the Azure driver (the block id
  and `Content-MD5`: MD5 stays, since Azure checks the block against it, hashed with `md5Of`) and
  in the memory bucket (MD5 of every object and three times of every part: `md5Of` for an object,
  `tagOf` once for a part, kept with its copy). The S3 driver and its vendors hash nothing
  themselves (the SDK's checksums are `WHEN_REQUIRED`), GridFS has no parts.
- **Numbers** (`workspaces/fs/bench/multipart.bench.ts`, `npm run bench`; Apple M3 Max, 16 cores,
  Node.js 26.12.1, load 15 to 18, 2026-12-24; medians of 7 rounds after one warm-up, three runs
  of each version in turn; before → after): `putPart` of 5 MiB 8.2 → 2.9 ms, processor time of
  every thread 8.2 → 4.0 ms, of the main thread 7.1 → 1.0 ms, longest delay of the event loop
  7.6 → 2.2 ms; `completeMultipart` of 192 MiB (39 parts) 110–115 → 54 ms, processor 256–267 →
  53–56 ms, main thread 68–77 → 8.5 ms; `put` of 8 MiB of bytes 14.0 → 13.4 ms, processor 14.3 ms
  and main thread 11.7 ms as before, longest delay 11.8 → 2.4 ms. A processor without SHA
  instructions (x86 before SHA-NI) was not measured: SHA-256 is slower than MD5 there, on the
  thread pool all the same.

## Upload validators and the probe (2026-11-26)

Moved to leyyo/file-mono on 2026-11-26 (`@leyyo/file-upload`, `@leyyo/file-probe`); its
`docs/design.md` has the section.
