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

                  ░██       ░██    ░████
                            ░██   ░██
 ░████████░██░████░██ ░████████░████████░███████
░██    ░██░███    ░██░██    ░██   ░██  ░██
░██    ░██░██     ░██░██    ░██   ░██   ░███████
░██   ░███░██     ░██░██   ░███   ░██         ░██
 ░█████░██░██     ░██ ░█████░██   ░██   ░███████
       ░██
 ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 bucket
🟩 storage
🟩 object-storage
🟩 gridfs
🟩 mongodb
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (@leyyo/document-mongodb).

# @leyyo/bucket-gridfs

The GridFS driver of `@leyyo/bucket`: objects in MongoDB through `GridFSBucket`, over a store of
`@leyyo/document-mongodb`. Meant for small installations that already run MongoDB and want no
separate object storage, not as the main store. The MongoDB driver comes from the `/sdk` entry of
`@leyyo/document-mongodb` (`import { mongodb } from '@leyyo/document-mongodb/sdk'`; the main entry
no longer exports it); applications never install it themselves.

```bash
npm install @leyyo/core @leyyo/bucket @leyyo/document @leyyo/document-mongodb @leyyo/bucket-gridfs
```

```ts
import { BUCKET_GRIDFS_CONFIG, BucketGridfs } from '@leyyo/bucket-gridfs';

BucketGridfs.configure(BUCKET_GRIDFS_CONFIG); // main: BUCKET_GRIDFS_*, falling back to DOCUMENT_MONGODB_*
BucketGridfs.named('reports').configure(BUCKET_GRIDFS_CONFIG); // BUCKET_GRIDFS_REPORTS_*

BucketGridfs.create('avatars')
  .configure({ url, database: 'files', name: 'avatars' }) // the options, no environment
  .native({ maxPoolSize: 5 }) // the MongoDB client options; optional
  .attach();
```

| Key                                | Fallback                      | Option                        |
| ---------------------------------- | ----------------------------- | ----------------------------- |
| `BUCKET_GRIDFS_URL`                | none (a secret)               | `url` (required)              |
| `BUCKET_GRIDFS_DATABASE`           | `DOCUMENT_MONGODB_DATABASE`   | `database` (required)         |
| `BUCKET_GRIDFS_USERNAME`           | `DOCUMENT_MONGODB_USERNAME`   | `username`                    |
| `BUCKET_GRIDFS_PASSWORD`           | none (a secret)               | `password`                    |
| `BUCKET_GRIDFS_SCAN_LIMIT`         | `DOCUMENT_MONGODB_SCAN_LIMIT` | `scanLimit` (the store's)     |
| `BUCKET_GRIDFS_NAME`               |                               | `name` (required): the bucket |
| `BUCKET_GRIDFS_PREFIX`             |                               | `prefix`                      |
| `BUCKET_GRIDFS_SHOULD_CREATE`      |                               | `shouldCreate`                |
| `BUCKET_GRIDFS_EAGER`              | `DOCUMENT_MONGODB_EAGER`      | `eager`                       |
| `BUCKET_GRIDFS_REQUEST_TIMEOUT_MS` |                               | `requestTimeoutMs`            |
| `BUCKET_GRIDFS_CHUNK_SIZE_BYTES`   |                               | `chunkSizeBytes` (255 KB)     |
| `BUCKET_GRIDFS_MAX_LIST_SCAN`      |                               | `maxListScan` (100000)        |

The config is a fork of `DocumentMongodbConfig`: a key that is not set falls back to
`DOCUMENT_MONGODB_*`, the secrets do not, and a bucket named other than `main` reads
`BUCKET_GRIDFS_{NAME}_*` without fallback. `BUCKET_GRIDFS_EAGER` falls back to
`DOCUMENT_MONGODB_EAGER` like the other keys (its own key wins), and the area's `BUCKET_EAGER` wins
over both.

## How it stores

- `name` is the GridFS bucket: the objects are in `{name}.files` and `{name}.chunks` of the
  database. The bucket exists when `{name}.files` does; `shouldCreate` creates both collections and
  the indexes GridFS reads with.
- An object is a GridFS file whose `filename` is its full key (with the connection's `prefix`). The
  media type, `Content-Disposition`, `Cache-Control` and the user metadata are in the file's
  `metadata` (`{ contentType, contentDisposition, cacheControl, user }`); the entity tag is the
  file's id.
- A write uploads a new revision and then deletes the older ones, so a reader sees the old object
  or the new one, never a part (bucket-t175, bucket-t177). A stream that fails leaves no chunks.
- `get` with a range reads only the chunks of the range. `list` reads the file documents of the
  prefix in key order, the newest revision of each, grouped under the delimiter. A group is never
  read through: once it is on the page, the next query starts past every key under it (for a
  delimiter that ends with an ASCII character; bucket-t179). One page reads at most `maxListScan` file documents
  (100000, `0` none); when they run out, the page ends early with a cursor, and a single key with
  more revisions than that fails with `BucketStorageError`. A negative or fractional
  `maxListScan` stops the start with the developer error `leyyo.bucket.invalid-max-list-scan`.
- **Behaviour change (2026-12-24):** `list` without a prefix, on a connection without one, gives every
  object (bucket-t357). Before, its first page was always empty.
- **Behaviour change (2026-12-25):** a download whose file is replaced or deleted while it is read fails with
  `BucketStorageError` (`reason: 'cut-short'`). Before, the stream ended early without an error, so a
  part of the object passed for the whole (bucket-t372).
- `copy` reads the object and writes it again: GridFS has no copy on the server.
- `requestTimeoutMs` is the `timeoutMS` of every call (5 minutes by default, `0` none), not of the
  upload and download streams (a transfer may take longer; it fails only when MongoDB stalls for
  that long); the client's own timeouts go to `.native(...)`.
- A `signal` of `put` or `copy` destroys the upload stream (GridFS takes no signal of its own); its
  chunks are then aborted as after a failure.

## Sweeping the chunks of killed uploads

GridFS writes the file document only after the last chunk, so a process killed while uploading (or
between the two deletes of a revision) leaves chunks that no file points to. `sweep()` removes them:
the chunks whose file id is older than `maxAgeMs` (24 hours by default; the time is in the
ObjectId, so an upload under way is younger and never touched) and that have no file document, at
most `limit` file ids a run (1000), found one per file through the `files_id, n` index. It gives
`{ orphanFiles, chunks, hasMore }`; an age or a limit that is not a whole number above 0 is the
developer error `leyyo.bucket.invalid-sweep`. The chunks collection is the GridFS bucket's
(`name`), shared by every connection on it whatever its prefix. The bucket never sweeps on its own:
call it from a scheduled job.

```ts
const { orphanFiles, hasMore } = await bucket.sweep({ maxAgeMs: 6 * 60 * 60 * 1000 });
```

## What it refuses

- Signed links: `hasLinks` is `false` and `signUrl` throws `DeveloperError`
  `leyyo.bucket.no-links`. Downloads and uploads go through the application.
- An atomic create: GridFS has no conditional write, so `canOverwrite: false` checks the key
  before and after the write (the later write is undone); two writes at the same moment may both
  win. A stream with `canOverwrite: false` is refused by the base, as for every driver.

## Sharing the MongoDB connection

When it opens (on its first call, or at bootstrap when it is eager) the bucket shares an attached
`DocumentMongodb` with the same connection parameters
(`url`, `database`, `username`, `password`, `scanLimit` and `.native(...)`, compared deeply;
`dsr.5.5`), so one set of `DOCUMENT_MONGODB_*` keys and `BUCKET_GRIDFS_URL` serve both with one
client. A shared store that has not opened yet (a document store opens on its first call unless it
is eager) is opened by the bucket then. Otherwise it opens a store of its own with the code of
`@leyyo/document-mongodb`, outside the document pool, and closes it at shutdown; a shared store
stays its host's. `bucket.store` is
the store the bucket runs on, `bucket.native` the `GridFSBucket` with its database and its two
collections.

## Tests

`BUCKET_GRIDFS_URL='mongodb://127.0.0.1:57017/?directConnection=true' BUCKET_GRIDFS_DATABASE=leyyo_test npm test`
runs the shared suite and the GridFS tests against `ly-mongo`; without the URL they are skipped.
