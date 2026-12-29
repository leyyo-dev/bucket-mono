# Use cases

The reasons behind the features of leyyo/bucket-mono, written down so the examples, the tutorials
and the getting-started guide (Phase 6 of `todo.md` in leyyo/common-mono) can tell the story behind
each API. One section per feature: the situation a team meets, what a NestJS team does about it
today, what Leyyo offers, and what it brings. The design is in `design.md`.

## Fifteen storages behind one API (2026-11-08)

**Situation.** The product stores uploads on AWS S3 in the cloud, on MinIO in a customer's data
center, on Azure Blob Storage for another customer and on a plain NFS share for a small
installation. Each SDK has its own calls, errors, metadata rules and signed URLs.

**In NestJS.** `@nestjs/storage` (1.0.0) gives named disks behind one API: `S3Disk` for S3 and the
storages that speak its protocol (R2, MinIO, B2, GCS through its XML API), `LocalDisk` for
development and tests, and `InMemoryDisk`. It has no disk for Azure, SFTP or GridFS; there teams use
the SDK in a custom provider, or a community abstraction such as Flydrive.

**What Leyyo offers.** `@leyyo/bucket` gives every connection the same calls (`put`, `get`, `read`,
`stat`, `exists`, `list`, `copy`, `delete`, `deleteMany`, `signUrl`), and drivers for a folder,
SFTP, generic S3, AWS, MinIO, Ceph RGW, Garage, SeaweedFS, Cloudflare R2, Backblaze B2, Wasabi,
DigitalOcean Spaces, Google Cloud Storage, Azure Blob Storage and MongoDB GridFS.

```ts
BucketMinio.create('avatars').configure(BUCKET_MINIO_CONFIG).attach(); // BUCKET_MINIO_AVATARS_*

@Injectable()
class AvatarService {
  @InjectBucket('avatars')
  accessor bucket!: BucketBase;

  async save(userId: string, image: Uint8Array): Promise<void> {
    await this.bucket.put(`users/${userId}.png`, image, { contentType: 'image/png' });
  }
}
```

**What it brings.**

- Moving from one storage to another is a setup line: keys, metadata and errors follow the same
  rules everywhere.
- Each S3 vendor has its own package with the presets it needs (path-style addresses, region,
  checksums only where required), so SDK defaults that break MinIO or Garage are handled once.
- `get` gives a web `ReadableStream` on every driver (`nodeStream()` for a Node.js `Readable`),
  also when the S3 SDK answers with a web `ReadableStream` or a `Blob`.
- The drivers have run on local MinIO, Garage, SeaweedFS, Ceph RGW, fake-gcs-server and Azurite;
  the suites on real AWS, R2, B2, Wasabi, Spaces, GCS and Azure accounts are still to run
  (todo [1]).

**bucket-u9** bucket-t228, bucket-t229

## Signed links that cannot carry stored XSS (2026-11-08)

**Situation.** A browser uploads a file through a signed URL and others download it the same way.
If the uploader can choose the media type, an HTML or SVG file with a script is served from the
storage's domain and runs in the reader's browser.

**In NestJS.** `signedUpload()` of `@nestjs/storage` binds the content type and the exact size.
`signedUrl()` makes a download link that forces a download only when a `filename` is given. With the
SDK presigners (GCS V4 signing, Azure SAS) both are details each team has to know.

**What Leyyo offers.** `signUrl(key, options)` makes a link that reads or writes one object for 1
second to 7 days. A `put` link binds the media type (`application/octet-stream` when none is
given); a `get` link answers with `Content-Disposition: attachment` unless the caller asks for
another.

```ts
const upload = await bucket.signUrl('docs/report.pdf', {
  method: 'put',
  contentType: 'application/pdf',
  expiresInSeconds: 600,
});
const download = await bucket.signUrl('docs/report.pdf'); // a download, never rendered inline
```

**What it brings.**

- Safe defaults on every storage: an uploaded HTML file is downloaded, not rendered.
- Browsers move the bytes directly; the service only signs.

**Why it is shaped this way.** Azure's SAS cannot bind the media type of an upload, so there the
`get` side is the guard.

**bucket-u10**

## Signed links on a plain folder (2026-11-08)

**Situation.** A small installation keeps files on a disk or an NFS share, but the front end is
written for signed links.

**In NestJS.** `LocalDisk` of `@nestjs/storage` signs links with HMAC to routes of the application,
which answer them with `serveSignedUrl()` and `receiveSignedUpload()`. It is made for development
and tests, and warns in production.

**What Leyyo offers.** The file system driver signs links with HMAC to a route of the application
(`link.baseUrl`, `link.secret`); the route checks them with `checkLink` and answers with `get` or
`put`, with `X-Content-Type-Options: nosniff` added.

```ts
const link = files.checkLink(request.url, request.method === 'PUT' ? 'put' : 'get');
if (link === undefined) {
  // answer 403
}
```

**What it brings.**

- The same front-end code for a folder and a cloud storage.
- The signature covers the full key and the route's path, so a link of one tenant never opens
  another's objects, even with a shared secret.

**bucket-u11**

## Create-only writes (2026-11-08)

**Situation.** Two requests upload the same invoice number at once; the second must not overwrite
the first.

**In NestJS.** `@nestjs/storage` has no create-only option. Check-then-write in service code, which
races, or the storage's conditional headers set by hand per SDK.

**What Leyyo offers.** `canOverwrite: false` on `put` and `copy` fails with `BucketConflictError`
(409) when the key exists. It is atomic where the storage keeps a condition (S3 `If-None-Match: *`
on AWS, MinIO, SeaweedFS and R2; GCS `ifGenerationMatch: 0`; Azure `If-None-Match: *`); elsewhere
the driver checks first, and says so.

```ts
await bucket.put(`invoices/${number}.pdf`, pdf, { canOverwrite: false });
```

**What it brings.**

- One option instead of three SDK-specific conditions.
- Whether the other S3 vendors (Wasabi, Spaces, Ceph, B2) keep the condition is still to be seen
  on accounts (todo [2]); until then they check first.

**bucket-u12**

## One key rule, and tenants sharing a bucket with a prefix

**Situation.** S3 accepts keys that Azure or a file system refuses; a key with `..` is a path
traversal on a folder. Several services or tenants should share one bucket without seeing each
other's objects.

**In NestJS.** `@nestjs/storage` has one key rule for its disks (`StorageInvalidKeyError`, 400), and
`S3Disk` takes a `prefix`. With the SDKs, each storage's own rules, learned when a migration fails.

**What Leyyo offers.** One key rule on every storage (not empty, at most 1024 bytes, no leading or
trailing `/`, no `.` or `..` segment, no `\`); metadata names and values limited to what every
storage keeps unchanged. `prefix` is a folder every key is written under and comes back without.

**What it brings.**

- An application can move between storages without renaming objects.
- Lists, links and errors show keys without the prefix, so tenant code never sees it.

**bucket-u13**

## A folder that behaves like object storage (2026-11-08, 2026-11-15)

**Situation.** On a disk or an NFS share, a process killed halfway leaves half-written files, a lost
mount silently fills the node's disk, and a million keys in one folder slow every listing.

**In NestJS.** `LocalDisk` of `@nestjs/storage` writes to a temporary file and renames it into
place, so a reader never sees half a file. It makes its root folder at the start, so a lost mount is
not noticed, and it warns in production. Otherwise, `fs` calls in service code.

**What Leyyo offers.** The file system driver spreads objects over SHA-1 folders, keeps metadata by
key, commits every write with an atomic rename, records intents and sweeps leftovers; it checks
when the bucket opens and on every `ping` that the root exists (and with `requireMount` that it is a mount). The
same layout runs on SFTP (`@leyyo/bucket-sftp`).

**What it brings.**

- A failed write never pairs new bytes with an old size or etag.
- A lost mount fails the open (the start, for an eager bucket) and the health check instead of
  filling the disk.
- `list` walks in key order by prefix and stops once its page is full.

**bucket-u14**

## GridFS for installations that already run MongoDB (2026-11-13)

**Situation.** A small installation has MongoDB and nothing else; adding an object storage is one
more server to run.

**In NestJS.** `@nestjs/storage` has no GridFS disk; `GridFSBucket` of the MongoDB driver is used
directly.

**What Leyyo offers.** `@leyyo/bucket-gridfs` keeps objects in GridFS behind the same API, sharing
the client of an attached `@leyyo/document-mongodb` store with the same parameters (naming the
default `connectionScope: 'process'` on one side only still shares it). It has no
links; downloads go through the service.

**What it brings.**

- The same code as on S3 until the installation grows; then a setup line changes.
- A write uploads a new revision and deletes the older ones, so a reader sees the old or the new
  object, never a mix.

**bucket-u15** bucket-t100

## One error class set, throttling as 429 (2026-11-14, 2026-11-15)

**Situation.** S3's `SlowDown`, Azure's `ServerBusy` and GCS's `rateLimitExceeded` mean the same; a
missing bucket is a setup mistake, not a 404 for the user.

**In NestJS.** `@nestjs/storage` has one `StorageServiceError` with the code, the status and the
operation of the storage, and classes of their own for a missing file (404), a wrong range (416), an
invalid key (400) and a key conflict (409). Throttling, a timeout and a missing bucket are told
apart by the fields. The errors of an SDK used directly are mapped by hand.

**What Leyyo offers.** Every library error comes out as one class with `bucket`, `op` and `key` in
its params: `BucketObjectNotFoundError` (404), `BucketConflictError` (409), `BucketQuotaError`
(429), `BucketTimeoutError` (504), `BucketUnavailableError` (503, the only one that marks a
connection down), `BucketNotFoundError` (500, the bucket itself), and more.

**What it brings.**

- Callers recognize errors by class on fifteen storages.
- Throttling fails one call; it never marks the connection down.

**bucket-u16**

## Downloads that cannot hold a connection forever (2026-11-16)

**Situation.** A client opens a download and stops reading. The stream holds a socket, a file
handle or a cursor until something gives up.

**In NestJS.** Usually nothing gives up.

**What Leyyo offers.** A download whose reader takes no bytes for `downloadIdleTimeoutMs` (60 s by
default) fails with `BucketTimeoutError` and gives back its connection, file or cursor;
`requestTimeoutMs` bounds the storage side without cutting a large transfer.

**What it brings.**

- Slow or vanished clients cannot exhaust the pool.

**bucket-u17**

## A memory bucket, a shared suite, health and metrics

**Situation.** Tests need a bucket with the same rules, fifteen drivers must not drift apart, and
operations should be visible.

**In NestJS.** `InMemoryDisk` of `@nestjs/storage` for tests, with signed links and without uploads
in parts. It has no suite for a disk of the team's own, no health check and no metrics.

**What Leyyo offers.** `BucketMemory` of `@leyyo/bucket/testing` and `bucketSuite` of `@leyyo/bucket-testing` (the memory
bucket passes the suite too); a health check `bucket-<name>` per connection and
`bucket_operations_total`, `bucket_operation_duration_seconds` metrics.

**What it brings.**

- Unit tests without a storage server, with production rules.

**bucket-u18**

## A bucket that opens on its first call (2026-11-27)

**Situation.** A service attaches buckets it uses only on some paths (an export, an archive), or
several storages for several customers. Opening every connection at start loads every SDK (the
AWS SDK alone is large), reaches every storage and slows every pod's start and cold start, even
when most buckets are never used.

**In NestJS.** `S3Disk` of `@nestjs/storage` signs its requests itself and loads no SDK, so there is
little to open late, and it sends no request at start; a wrong key shows on the first call. An SDK
client made in a provider's factory is loaded with its module, and which ones are made late is
decided per provider by hand.

**What Leyyo offers.** A bucket connection opens on its first call: its driver loads its SDK then
(`await import(...)`), and concurrent first calls share one open. Its config and options are still
read and checked at start, and its health check is `UP` (idle) until then. `eager: true`,
`BUCKET_{DRIVER}_EAGER` (every driver, GridFS and SFTP included) or the area's `BUCKET_EAGER` (which
wins) open it at start; `shouldCreate` always does, since the bucket is created then, and is
refused with `connectionScope: 'request'` (`leyyo.bucket.create-request`): a bucket made per
request is created in a deploy or migration step. The memory
bucket opens at start by default. The SDKs come from the drivers' `/sdk` entries
(`@leyyo/bucket-s3/sdk`, `@leyyo/bucket-gcs/sdk`, `@leyyo/bucket-azure/sdk`), so importing a
driver loads none.

```ts
BucketS3.named('exports').configure(EXPORTS_CONFIG); // read at start, opens on its first call
BucketS3.named('avatars').configure({ ...options, eager: true }); // opens at start
BucketS3.named('uploads').configure({ ...options, shouldCreate: true }); // created at start
// BUCKET_EAGER=true: every bucket opens at start, without a code change
```

**What it brings.**

- A start that loads and connects only what it uses; a wrong config still stops the start.
- Operations choose per environment, with one key, whether buckets open at start; a bucket that
  must be created is never left for later.
- Tests that use the memory bucket read `native` right after the start.
- A wrong secret or a missing bucket fails the first call with its error class.
- A connection attached later than the start of `BucketHost` (inside a bootstrap or a ready hook
  of the application, or while it runs) joins the same way, nothing to declare: its options are
  checked, its first call opens it, an eager one opens at once, and it closes at shutdown
  (2026-12-23).
- A first open that fails costs one call: a required bucket tries again on its next call, an
  optional one is marked down and opened again in the background.
- `connectionScope` (`process`, `request`) is in the options already, so a driver that opens a
  client per request on an edge runtime comes later without changing the API; the open on the
  first call stays as it is.

**bucket-u284** bucket-t279, bucket-t280, bucket-t281, bucket-t282, bucket-t283, bucket-t285, bucket-t336, bucket-t337, bucket-t338

**bucket-d294** bucket-t292 — `connectionScope: 'request'` on a driver that runs `process` only:
refused at attach, or at start when the options come from a config, never ignored.

**bucket-e295** bucket-t293 — A driver that lists `request` in its `connectionScopes` runs per
request, and a bucket of that scope still opens on its first call.

**bucket-d296** bucket-t293 — `eager` with `connectionScope: 'request'`: refused
(`leyyo.bucket.eager-request`), the option at attach, or `BUCKET_EAGER=true` at start; never
ignored.

**bucket-d297** bucket-t293 — `shouldCreate` with `connectionScope: 'request'`: refused
(`leyyo.bucket.create-request`), at attach for options in code or at start for a config; the
bucket is created in a deploy or migration step instead.

## Signed CDN links (planned, todo [6])

Links point at the storage itself today. A CDN in front of public objects, with signed CDN URLs,
is planned for the end of the leyyo work (the user, 2026-11-13).

**bucket-u19**

## At parity with NestJS

- Reading and writing objects on one storage with its SDK: the same SDKs are underneath, and
  `native` gives their clients for anything the base does not cover.
- Several disks behind one API: `@nestjs/storage` (S3 and its kin, a local folder, memory) and
  Flydrive offer that too, with fewer drivers.

**bucket-u20**

## One body for Node.js and web code (2026-11-28)

**Situation.** A service streams downloads to an HTTP response on Node.js, and another hands the
same objects to a fetch handler (`Response`) or reads them with `for await`. Uploads come from
a file (`createReadStream`), from a `fetch` body (a web stream) or from a generator that yields
bytes as a socket delivers them.

**In NestJS.** `StreamableFile` takes a Node.js `Readable` or a `Buffer`, and `@nestjs/storage`
gives a Node.js `Readable` on every disk. The SDKs each give their own body type (the AWS SDK a
Node.js stream on Node.js and a web stream or `Blob` on its fetch handler, GCS and GridFS Node.js
streams), and the service converts to web streams by hand.

**What Leyyo offers.** `BucketObject.body` is a web `ReadableStream<Uint8Array>` on every driver;
`nodeStream()` gives the same content as one Node.js `Readable` for `pipe` and `pipeline`. `put`
takes text, bytes, a web stream, an async iterable of bytes or a Node.js `Readable`, text chunks
written as UTF-8.

```ts
const object = await bucket.get('report.pdf');
object.nodeStream().pipe(res); // Node.js
// or: return new Response(object.body); // a fetch handler

await bucket.put('upload.bin', request.body!); // the web stream of a fetch Request
```

**What it brings.**

- One body type whatever the driver, with the platform's standard stream as the default.
- Node.js code keeps `pipe` and `pipeline` through `nodeStream()`; `for await` and
  `node:stream/consumers` work on both.
- A chunk that is not bytes or text fails the `put` with `BucketInputError`, not deep inside a
  storage SDK.

**Why it is shaped this way.** Breaking for code that used `body` as a Node.js stream
(`object.body.pipe(res)` becomes `object.nodeStream().pipe(res)`); the web stream is the type that
every runtime and `fetch` share, while the Node.js stream stays one call away.

**bucket-u291** bucket-t289, bucket-t290

## An object written in parts from any pod (2026-11-28)

**Situation.** A resumable upload of a 2 GB video reaches the service chunk by chunk, each chunk
on whichever pod the load balancer picks. The service wants to hand each chunk to the storage as it
arrives, instead of keeping every chunk until the last one and writing the file again, and the
object must appear only when every part is there.

**In NestJS.** `@nestjs/storage` has uploads in parts on `S3Disk` only, where the client sends each
part to a link of `signedUploadPart()`; `LocalDisk` and `InMemoryDisk` have none. For the other
storages the SDK is called by hand: Azure's blocks (`stageBlock`, `commitBlockList`) are another
API, a folder has none, and the part limits and errors of each storage are learned when a call
fails.

**What Leyyo offers.** `startMultipart(key, options)` gives `{ key, uploadId }`, plain text a
caller keeps in its store; `putPart(upload, partNumber, bytes)` gives `{ partNumber, etag,
sizeBytes }`; `completeMultipart(upload, parts)` puts the parts together in the order of their
numbers and `abortMultipart(upload)` gives the upload up. S3 and every S3 vendor use S3's own
multipart upload, Azure takes blocks on a blob of the upload's own in `.leyyo-parts/<uuid>/` and
copies it to the key, GCS composes part objects kept in
`.leyyo-parts/<uuid>/` (32 per compose request, chained), the file system and SFTP drivers emulate
it in `.leyyo-tmp`, and the memory bucket keeps the parts in memory. `hasMultipart` and `partLimits`
(S3's 5 MiB, 5 GiB and 10000 by default; GCS 1 byte, 5 TiB and 10000) say what the driver
takes.

```ts
const upload = await bucket.startMultipart('videos/a.mp4', { contentType: 'video/mp4' });
const parts = [await bucket.putPart(upload, 1, first), await bucket.putPart(upload, 2, last)];
await bucket.completeMultipart(upload, parts);
```

**What it brings.**

- Parts written from any process, on S3, its vendors, Azure, GCS, a folder and SFTP, through one
  API.
- A wrong part number, an empty part, an empty upload id, parts out of order or too small, and a
  part the storage does not have are refused with `BucketInputError` naming the field, before or
  instead of the storage's own error; an upload that is gone is `BucketObjectNotFoundError`.
- No driver reads the bytes of a part after `putPart` settles, so a caller that writes many parts
  (the chunks of a resumable upload) fills one buffer again instead of allocating one a part.
- A driver without parts (GridFS for now) says so with `hasMultipart: false`, and every
  call there is the developer error `leyyo.bucket.no-multipart`, so a caller falls back to `put`
  with a stream.

**Why it is shaped this way.** Azure has no upload of its own, and the uncommitted blocks of a
blob belong to every writer of it, so the blocks go to a blob of the upload and the key gets a copy
of it at the completion (bucket-t377); the headers are kept in the storage, never in the upload id
a client may hold (bucket-t378). GCS has no multipart upload of S3's
kind: a resumable session takes its bytes only in order and in multiples of 256 KiB, which breaks
parts in any order, so each part is an object of its own, composed at the completion and never
listed; an upload left open keeps its parts until a lifecycle rule of the bucket on `.leyyo-parts/`
removes them.

**bucket-u305** bucket-t299, bucket-t300, bucket-t301, bucket-t302, bucket-t303, bucket-t304, bucket-t331, bucket-t339
