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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 bucket
🟩 storage
🟩 object-storage
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/bucket

The object storage base of the Leyyo platform for Node.js. A driver (`@leyyo/bucket-s3`,
`@leyyo/bucket-gcs`, ...) creates a named connection; this package gives every connection the
same setup, the same calls and the same errors, and puts them into the lifecycle and DI.

```ts
import { Injectable } from '@leyyo/core';
import { InjectBucket, type BucketBase } from '@leyyo/bucket';
import { BUCKET_AWS_CONFIG, BucketAws } from '@leyyo/bucket-aws';

BucketAws.create('avatars') // `main` without a name
  .configure(BUCKET_AWS_CONFIG) // BUCKET_AWS_AVATARS_*, or the options themselves:
  // .configure({ name: 'prod-avatars', prefix: 'users', linkTtlSeconds: 600, region: 'eu-central-1' })
  .attach(); // config read at bootstrap; opens on its first call, closes at shutdown

@Injectable()
class AvatarService {
  @InjectBucket('avatars')
  accessor avatars!: BucketBase;
  @InjectBucket(BucketAws, 'avatars')
  accessor s3!: BucketAws; // typed `native`

  async save(userId: string, image: Uint8Array): Promise<string> {
    await this.avatars.put(`${userId}.png`, image, { contentType: 'image/png' });
    return this.avatars.signUrl(`${userId}.png`); // a link the browser reads directly
  }
}
```

| Member                                                                                                                                         | What it does                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `put(key, body, options?)`                                                                                                                     | writes text, bytes or a stream (web, async iterable, Node.js), with its media type and metadata |
| `get(key, { range? })`                                                                                                                         | `{ info, body, nodeStream() }`, the body a web stream; a range reads only those bytes           |
| `read(key, { maxBytes? })`, `stat(key)`, `exists(key)`                                                                                         | the whole object (64 MiB at most by default); what the storage knows of it; whether it exists   |
| `list({ prefix, delimiter, limit, cursor })`                                                                                                   | a page in key order, groups under a delimiter, `cursor` for the next                            |
| `copy(from, to, options?)`                                                                                                                     | inside the bucket, with the media type and metadata                                             |
| `delete(key)`, `deleteMany(keys)`                                                                                                              | a missing object is not an error                                                                |
| `signUrl(key, { method, expiresInSeconds, ... })`                                                                                              | a link that reads (`get`) or writes (`put`) one object, up to 7 days                            |
| `ping()`                                                                                                                                       | the health check: the bucket exists                                                             |
| `startMultipart(key, options?)`, `putPart(upload, n, bytes, options?)`, `completeMultipart(upload, parts, options?)`, `abortMultipart(upload)` | an object written in parts, from any process; `hasMultipart`, `partLimits`                      |
| `native`, `mapError(e, op?)`                                                                                                                   | the library's client, once open; its errors turned into the classes below                       |
| `buckets.get(name?)`, `buckets.get(Class, name?)`                                                                                              | the connection of a name, typed by its class                                                    |

Every driver's options (and config, `BUCKET_{DRIVER}_*`) have the bucket's `name` in the storage (an Azure container, a folder of the file
system driver), a `prefix` the connection works under (keys come back without it, so several
connections share a bucket), `shouldCreate`, `eager` (see "When a connection opens"), `connectionScope` (options in code only, see "Connection scope"), `linkTtlSeconds` (3600) and `requestTimeoutMs` (`dsr.10.3`: 5 minutes by default,
5 seconds for the file system and SFTP drivers, `0` for no limit). A request that runs out of it,
or a transfer whose storage stalls that long, fails with `BucketTimeoutError`; a long transfer that
keeps moving is never cut (bucket-t90, bucket-t89). `downloadIdleTimeoutMs` (60 seconds by default, `0` for none) ends the
body of a `get` whose reader takes no bytes for that long, with `BucketTimeoutError`, so a download
nobody reads gives back its connection, file or cursor; a reader that keeps taking bytes, however
slowly, is never cut (bucket-t91). Both are whole milliseconds up to 2147483647.
Keys are paths without a leading or trailing `/`, `.` or `..`; a list `prefix` has no `.` or `..`
segment either; metadata names are lowercase letters, digits and `_`. `canOverwrite: false` makes `put` and `copy` refuse an existing key.

Links never let their holder choose what a browser does with the object: a `put` link binds the
media type of the upload (`contentType`, `application/octet-stream` when none is given), and a
`get` link answers with `Content-Disposition: attachment` unless `contentDisposition` asks for
another (`inline` only for a type that is safe to render, never a user's HTML or SVG; bucket-t83, bucket-t190).

A `put` link can also bind the size of the upload: `contentLengthBytes` is the exact size in
bytes, so the holder can write neither more nor less than it declared (a direct upload from a
browser that told the service its file's size). It is a whole number from 0, only on a `put` link
(`BucketInputError` with `field: 'contentLengthBytes'` otherwise). `canBindSize` says whether the
driver binds it; where it cannot (Azure), `signUrl` refuses the option with the developer error
`leyyo.bucket.no-size-binding` instead of signing a link without the bound. How each driver binds
it:

| Driver             | How                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------ |
| S3 and its vendors | `Content-Length` is a signed header of the presigned URL; another size fails the signature |
| GCS                | `x-goog-content-length-range: <n>,<n>` is signed; the uploader sends that header as it is  |
| File system, SFTP  | the size is signed into the link; `checkLink` takes the request's `Content-Length`         |
| Azure              | cannot: a SAS signs no request header (`canBindSize` is `false`)                           |
| GridFS, memory     | GridFS has no links; the memory bucket only writes `length` into its link                  |

The bound is exact, not a maximum: a maximum needs a POST form policy on S3
(`content-length-range`), which is another kind of link than a URL to `PUT` to.

A multipart upload writes an object in parts that may come from different processes (the chunks
of a resumable upload reaching any pod): `startMultipart` gives `{ key, uploadId }`, plain text to
keep; each `putPart(upload, partNumber, bytes)` gives a part (`{ partNumber, etag, sizeBytes }`)
to keep with it; `completeMultipart(upload, parts)` puts them together in the order of their
numbers, and `abortMultipart(upload)` gives the upload up. `hasMultipart` says whether the driver
has them (S3 and its vendors, Azure, GCS by composing part objects, the file system and SFTP
drivers by emulation, the memory bucket; not GridFS yet), and the base refuses them elsewhere with
the developer error `leyyo.bucket.no-multipart`. `partLimits` gives the smallest part but the last,
the largest part and the most parts (S3: 5 MiB, 5 GiB, 10000; Azure: 1 byte, 4000 MiB, 50000; GCS:
1 byte, 5 TiB, 10000); the base checks them
before the call (`BucketInputError` with `field` `partNumber`, `bytes`, `uploadId` or `parts`).

```ts
const upload = await bucket.startMultipart('videos/a.mp4', { contentType: 'video/mp4' });
const parts = [await bucket.putPart(upload, 1, first), await bucket.putPart(upload, 2, last)];
await bucket.completeMultipart(upload, parts);
```

No driver reads the `bytes` of a `putPart` after the call settles (it has sent them, copied them
or cut its request by then), so a caller that writes many parts fills one buffer again and again
instead of allocating one per part (bucket-t339, in the suite of every driver); until the call
settles the bytes must stay as they are. An entity tag is the storage's own text: keep it as it
came and never read a hash of the content out of it.

A driver that hashes what it writes does it off the event loop with `bucketDigest`, so a part or an
object of some MiB never holds the other requests of the process: `tagOf(bytes)` is the tag of a
part a driver names itself (the first 32 hex characters of the SHA-256, hashed on the thread pool),
`md5Of(bytes)` and `update(hash, bytes)` hash in slices of 512 KiB with a turn of the event loop
between them, where a storage or S3's form of an etag asks for MD5 (bucket-t341).

The writes take a `signal` (`AbortSignal`): `put(key, body, { signal })`, `copy(from, to, { signal })`,
`startMultipart(key, { signal })`, `putPart(upload, n, bytes, { signal })` and
`completeMultipart(upload, parts, { signal })` (`BucketCallOptions`). An aborted signal rejects the
call at once with its reason, as it is (never mapped to an error class), and stops it before the
driver is called when it is aborted already. The driver passes the signal on to its library, so
the request is cut instead of left running: S3 (the SDK's `abortSignal`, and the managed upload of
a stream), Azure (`abortSignal`), the file system and SFTP drivers, GridFS and the stream uploads
of GCS (the signal destroys the write stream), and GCS's single-request writes and parts (through
a write stream when a signal is given). Copies of the file system, SFTP and GCS and the completion
of the file system, SFTP and GCS uploads take no signal in their library: the call still rejects at
once, and the work ends on its own. A request the storage had taken whole before the abort may
still land; a part written again under its number replaces it.

```ts
const deadline = AbortSignal.timeout(30_000);
await bucket.putPart(upload, 3, bytes, { signal: deadline });
```

Errors: `BucketUnavailableError` (503), `BucketTimeoutError` (504: a request that did not
finish in time), `BucketQuotaError` (429: the storage throttled it), `BucketAuthenticationError` and `BucketNotFoundError` (500: refused
credentials or rights, the bucket itself missing; problems of the setup),
`BucketObjectNotFoundError` (404), `BucketConflictError` (409),
`BucketRangeError` (416), `BucketInputError` (400, `field` names the value),
`BucketObjectTooLargeError` (413, an object larger than the `maxBytes` of `read`),
`BucketFullError` (507: the storage has no room left, a full disk or quota) and
`BucketStorageError` for anything else. The params hold the connection, the operation and the
key; the original error is the cause.

**Behaviour change (2026-12-25):**

- A `put` whose stream fails says so with `BucketInputError` (`field: 'body'`, `reason:
'source-failed'`, the error of the stream as the cause) and leaves the health of the connection
  alone. Before, a stream over a broken socket was `BucketUnavailableError` and marked the
  connection down (bucket-t361, bucket-t362).
- A stream `put` stopped by its signal never stores what came so far. Before, the body ended as if
  it were whole, so the memory bucket kept a cut object (bucket-t371).
- A download that ends before its last byte fails with `BucketStorageError` (`reason:
'cut-short'`, `receivedBytes`, `sizeBytes`). Before, an object replaced or deleted while it was
  read could come as a shorter one without an error (GridFS; bucket-t372, bucket-t373).
- A closed or aborted start gives up the open that is running (bucket-t359, bucket-t360).
- `isPutCreateAtomic` and `isCopyCreateAtomic` of a bucket say whether `canOverwrite: false` is
  atomic on its storage; where it only checks the key first, the first such call logs a warning.

## Bodies

The body of a `get` is a web stream, `ReadableStream<Uint8Array>`, on every driver and every
runtime; `nodeStream()` gives the same content as a Node.js `Readable`, for Node.js code that pipes.
Read one of the two to the end, or stop it: `body.cancel()`, or `destroy()` of the Node.js stream.
`nodeStream()` takes over `body`, so read only one of them; every call gives the same stream.

```ts
const object = await bucket.get('report.pdf'); // then one of these:

// the web stream: a Response of a fetch handler, async iteration, node:stream/consumers
return new Response(object.body, { headers: { 'Content-Type': object.info.contentType } });
for await (const chunk of object.body) {
  /* a Uint8Array */
}
const content = await text(object.body); // `text`, `buffer`, `json` of node:stream/consumers

// the Node.js stream: pipe it into a response or a file
object.nodeStream().pipe(res);
await pipeline(object.nodeStream(), createWriteStream(path)); // node:stream/promises
```

`put` takes text (written as UTF-8), bytes (`Uint8Array`, a `Buffer` too), a web stream, an async
iterable of bytes, or a Node.js `Readable` (`BucketBody`). A text chunk of a stream (a `Readable`
with an encoding) is written as UTF-8; any other chunk that is not bytes fails the `put` with
`BucketInputError` (`field: 'body'`). A stream that was not written whole is closed (its file or
socket does not stay open), and a stream with `canOverwrite: false` is the developer error
`leyyo.bucket.stream-create-only`.

The unread timer of `downloadIdleTimeoutMs` starts when `get` returns the body and runs again after
every chunk the reader took, so a body that nobody starts to read is failed too.

### Moving from a Node.js body (breaking)

Before `@leyyo/bucket` 2.0.27 `body` was a Node.js `Readable`. It no longer has `.pipe`, `.on`,
`.once` or `.destroy`; a project changes these lines:

| Before                                             | Now                                                   |
| -------------------------------------------------- | ----------------------------------------------------- |
| `object.body.pipe(res)`                            | `object.nodeStream().pipe(res)`                       |
| `pipeline(object.body, out)`                       | `pipeline(object.nodeStream(), out)`                  |
| `object.body.on('data', ...)`, `.once('end', ...)` | `object.nodeStream().on(...)`, or `for await` on body |
| `object.body.destroy()`                            | `await object.body.cancel()`                          |
| a function typed `(body: Readable)` given `body`   | give it `object.nodeStream()`                         |

These keep working as they are: `for await (const chunk of object.body)` (the chunks are
`Uint8Array`s, no longer `Buffer`s: `Buffer.from(chunk)` where a `Buffer` is needed) and `buffer`,
`text`, `json` of `node:stream/consumers`. `put` still takes a Node.js `Readable`.

### Writing a driver

The protected contract of `BucketBase` is on web streams too, so a driver of another repo changes
with it:

- `readObject` returns a `BucketRead` (`{ info, body }`, `body` a web stream), not a
  `BucketObject`; a library's Node.js stream goes in as `Readable.toWeb(stream)`. The base adds
  `nodeStream()`, the unread timer and the metrics.
- `BucketWrite.body` of `writeObject` is a `Uint8Array` or a web stream: every stream the caller
  gave (an async iterable, a Node.js stream) is a web stream there. A library that needs a Node.js
  stream gets `Readable.fromWeb(body)`.
- `idleRead(source, ms)` takes and gives a web stream; `idleWrite(body, ms, write)` takes a web
  stream and hands `write` a web stream.

## Hooks

`buckets.hook(...)` attaches a hook, so an application that comes later (a registry, a server of its
own) learns which connections the service opens and closes (`docs/hooks.md` of leyyo/common-mono).
It takes a `BucketHook` (`opened`, `closed`) or a `HookTransport` of `@leyyo/core`, whose `send`
gets the channels `bucket.opened` and `bucket.closed`:

```ts
buckets.hook({ opened: (e) => registry.opened(e), closed: (e) => registry.closed(e) });
buckets.hook(transport, { digestKey: { id: 'k1', secret: hookKey } }); // a HookTransport
```

`opened` (`SourceOpened` of `@leyyo/core`) tells the area, the driver, its class and the name;
whether options or a config were given (with the config's section and where each key came from,
never a value); the resolved options with every `@Secret()` field of the driver's config as an
HMAC-SHA256 digest made with `digestKey` (left out without a key); the fields only code gives, named
in `omitted`; whether `.native(...)` was given (never its values) and, for a driver built on another
repo's driver (bucket-sftp on legacy-sftp: `legacy`) that shares an attached connection of it
(`dsr.5.5`), `sharedWith`, its area and name (bucket-t312, bucket-t225). `closed` (`SourceClosed`) tells how long the
connection was open.

A hook is attached at three levels (section 1.1 of `docs/hooks.md` of leyyo/common-mono):
`sourceHooks.hook(h)` of `@leyyo/core` for every data source of the process, `buckets.hook(h)` for
every bucket connection, and `.hook(h)` of a setup for that connection only. A connection with
hooks of its own sends its events only to them and skips the defaults (every data source, the
area); a default attached with `{ override: true }` takes its events too, and its own hooks are
skipped then. `.hook(...)` is the one setup method that may be called several times; each call
adds a hook:

```ts
BucketS3.named('avatars').configure(BucketS3Config).hook(auditHook);
```

A hook runs after the work and is never awaited by it; a failing hook is logged and dropped, so it
never fails `connect` or `close` (bucket-t311, test-t32). Nothing is built while no hook is attached. Only the application
attaches.

## When a connection opens

A bucket only makes calls to its storage (its `direction` is `outbound`), so a connection opens on
its first call, not at bootstrap. Until then its driver has loaded no SDK and made no connection;
concurrent first calls share one open.

- `BucketHost` reads and checks the config and the options of every attached connection at
  bootstrap, opened or not: a missing or wrong value stops the start.
- A connection may be attached later than that: inside a bootstrap or a ready hook of the
  application (a driver chosen by the config, loaded with `await import(...)`), or while the
  application runs. `BucketHost` takes it in as it is attached, nothing to declare: its first
  call opens it, it has its health check and closes at shutdown. During the start its options are
  checked and an eager one (or one with `shouldCreate`) opened before the application runs, so a
  wrong value or an unreachable storage still stops the start (the `ready` or `verify` hook
  `BucketHost.connectLate`); while the application runs such a failure is logged as an error and
  the call fails (bucket-t336 … bucket-t338). `@OnBootstrap({ before: [BucketHost] })` is not
  needed for it (it works too).
- A config reference the driver cannot read is a developer error with core's keys, the same in every
  area: `leyyo.core.config.no-config` when the setup is built (`.attach()`, or the start for a setup
  that is not attached) and the driver has no config, so it takes options only, or its config is not
  a `@Config` class (for a name other than `main`); `leyyo.core.config.wrong-config` when the
  options are read at start and the reference names another driver's config. Both carry `area`
  (`bucket`) and `name` (the connection) in their params; `wrong-config` adds `expected` and
  `actual`, the two config classes.
- A wrong secret, a missing bucket or a storage that is down shows on the first call, which fails
  with the error of the open (`BucketAuthenticationError`, `BucketNotFoundError`,
  `BucketUnavailableError`, ...).
- A first open that fails costs that call only. A required connection fails it (a refused or
  unreachable storage as `BucketUnavailableError`), is not marked down, and opens again on its next
  call. An optional one is marked down: its next calls fail at once with `BucketUnavailableError`,
  without an open, and it is opened again in the background (see "Optional connections").
- The health check of a connection that has not opened yet is `UP` (idle), so readiness does not
  wait for it.
- `.native` before the open throws the developer error `leyyo.bucket.not-open`: await
  `bucket.connect()` first, read it after a call, or make the connection eager.

A connection opens at bootstrap when it has `shouldCreate` (its bucket is created then), or else
when it is eager; a required one that cannot open stops the start. A connection of the `request`
scope never opens at start (see "Connection scope"; bucket-t293). Whether a connection is eager, the first that
is set wins:

| Where                                                                                     | Reaches                                                     |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `shouldCreate`                                                                            | that connection, at start; refused with the `request` scope |
| `BUCKET_EAGER` (`BucketConfig`, `BUCKET_CONFIG`)                                          | every bucket connection of the process                      |
| `eager` of its options: `.configure({ eager })`, or `BUCKET_{DRIVER}_EAGER` of its config | that connection                                             |
| the driver's default (`static defaultEager`)                                              | off; on for the memory bucket                               |

`BUCKET_{DRIVER}_EAGER` exists for every driver, `BUCKET_GRIDFS_EAGER` and `BUCKET_SFTP_EAGER`
included. `BUCKET_EAGER=true` makes operations open every bucket at start without a code change;
`BUCKET_EAGER=false` leaves every one, the memory bucket too, for its first call, except those with
`shouldCreate`. The memory bucket (`BucketMemory`) loads no SDK and opens nothing real, so it opens
at bootstrap by default; `eager: false` leaves it for its first call. `bucket.$leyyo.isEager()`
tells what was decided.

### Connection scope

`connectionScope` of the options (`BucketOptions`, a `BucketConnectionScope`) says how long the
client lives: `process` (the default) opens it once (at bootstrap when a connection is eager, else
on its first call) and shares it with every call until shutdown, so `native` is one object for the
process. `request` is for runtimes that forbid reusing a socket across requests (Cloudflare
Workers): one client per request, so `native` belongs to the request that reads it and is never kept
in a field or across requests. `bucket.connectionScope` tells the scope, once the config is loaded
for a connection that reads its config.

- It is given in code only (`.configure({ connectionScope })`): no driver config reads it, since it
  follows the runtime, not the deployment.
- Every driver runs `process` only today, `BucketMemory` included. `request` on one is the developer
  error `leyyo.bucket.unsupported-scope`, never ignored: at `.attach()` for options in code, or at
  start when a driver turns the values of its config into options that ask for it (bucket-t292). A driver that
  runs per request adds `request` to its `connectionScopes`.
- The scope does not change when a connection opens: a `process` connection is still left for its
  first call unless it is eager.
- A connection of the `request` scope never opens at start, also on a driver that opens at start by
  default: `eager: true` in its options, or `BUCKET_{DRIVER}_EAGER` in its driver's config, is the
  developer error `leyyo.bucket.eager-request`, at `.attach()` for options in code or at start for a
  config, and `BUCKET_EAGER=true` fails the start with it too while such a connection is attached (bucket-t293).
- `shouldCreate: true` with the `request` scope is the developer error
  `leyyo.bucket.create-request`, at `.attach()` for options in code or at start for a config:
  creating the bucket opens the connection at start, and a request is no place to create one. Create
  the bucket in a deploy or migration step and leave `shouldCreate` out, or use
  `connectionScope: 'process'`.
- A driver that shares an attached connection of another repo's driver (`dsr.5.5`: bucket-sftp on
  legacy-sftp, bucket-gridfs on document-mongodb) takes `connectionScope: 'process'` as the default
  it is when it compares the parameters: named on one side only, the connection is still shared.

## Transport policy

Since 2026-12-02 (common-1660) every driver reports the address it calls to the transport policy
of `@leyyo/core` (`transportOf(options)` of the base), at attach for options given in code and when
the config is read (at start) for a config section: an address that leaves the machine without
verified TLS (`http://` off loopback) is refused (`leyyo.core.transport.refused`) unless the
connection has `insecure: { reason }` (`BUCKET_<DRIVER>_INSECURE_REASON`, a field every driver's
config shares) or its host is in the trusted network of the deployment (`TRANSPORT_TRUSTED_HOSTS`).
The reason is required in `staging` and `production`; every exception is warned about once and
listed in the health output (`transport-exceptions`). The S3 family reports `endpoint`, GCS
`apiEndpoint`, Azure its blob endpoint; the providers' own addresses are `https`, and a storage on
this machine needs nothing. The file system and memory drivers open no connection; the SFTP and
GridFS drivers rest on `@leyyo/legacy-sftp` and `@leyyo/document-mongodb`.

## Optional connections

Every connection is required: an eager one (or one with `shouldCreate`) that cannot open at
bootstrap stops the start, and one that opens on its first call fails that call. A connection the
application can run without says so where it is defined:

```ts
BucketS3.named('thumbnails').configure(THUMBNAILS_CONFIG).optional();
```

When it cannot open, it is logged once as down (`connections` of `@leyyo/core`) and tried again
in the background; its operations fail at once with `BucketUnavailableError` until it is back,
logged once too. An operation that fails with `BucketUnavailableError` marks it down the same
way; no other class does (a timeout or a refused right fails only that operation). Its health
check shows `required: false`, and `usedBy` lists the classes that inject it (`@InjectBucket`).

A `connect()` while another is in flight (a probe that runs while the start still opens it)
shares that open; `close()` waits for it and closes its client, so a shutdown during a probe
leaves no client behind. A bucket that fails to close at shutdown is logged as a warning with its
name; the others still close.

## Health and metrics

`BucketHost` gives every connection a non-critical health check, `bucket-<name>` (`ping()`),
through `healthChecks` of `@leyyo/core`, and `bucketMetrics` measures the operations through
`metricFactory` of `@leyyo/core`:

| Metric                              | Labels                       |
| ----------------------------------- | ---------------------------- |
| `bucket_operations_total`           | `connection`, `op`, `result` |
| `bucket_operation_duration_seconds` | `connection`, `op`           |

`op` is `connect`, `put`, `get`, `stat`, `list`, `copy`, `delete`, `sign`, `ping` or `multipart`
(`read` counts as `get`, `exists` as `stat`, every call of a multipart upload as `multipart`); `result` is `ok`, `not-found`, `conflict` or `error`. They
are measured in the base, so every driver has them. A `get` is measured, and reported to the
health of the connection, when its body ends or fails (2026-11-15): a download that breaks halfway
counts as an `error`, a body the caller stops reading early as `ok`. The labels never hold a key, a prefix or
metadata (bucket-t97). The checks run and the metrics reach the metrics endpoint once the application imports
`@leyyo/app-infra`, which plugs into these contracts; without it nothing is checked or measured.

## Testing

`@leyyo/bucket/testing` has `BucketMemory` (for tests of code that uses a bucket) and
`bucketSuite` (of `@leyyo/bucket-testing`), the tests every driver passes; the memory bucket passes them too.

```ts
import { BucketMemory } from '@leyyo/bucket/testing';

const avatars = BucketMemory.create('avatars').configure({}).attach(); // no server; the name is the connection's
await avatars.connect(); // without BucketHost; with it the memory bucket opens at bootstrap
await avatars.put('a.txt', 'hello');
avatars.native; // the objects by full key
```

The memory bucket keeps its objects as long as the connection object lives, closing included.
Its links are `memory://<bucket>/<key>?method=get&expires=<epoch seconds>` (with `type`, `length`
and `disposition` when bound); nothing serves them.

<!-- lists:start -->

## Environment variables

| Key            | Type                 | Default    | Secret | Aliases |
| -------------- | -------------------- | ---------- | ------ | ------- |
| `BUCKET_EAGER` | boolean \| undefined | (optional) |        |         |

`BucketConfig` (`BUCKET_CONFIG`): `true` opens every bucket connection at start, `false` leaves every one for its first call; it wins over the `eager` of each connection, not over `shouldCreate`. With a connection of the `request` scope attached, `true` fails the start (`leyyo.bucket.eager-request`).

## Errors

The error classes the package defines.

| Error                       | Status | Extends                    | Message                                                                             |
| --------------------------- | ------ | -------------------------- | ----------------------------------------------------------------------------------- |
| `BucketAuthenticationError` | 500    | `BaseError`                | Bucket {{connection}} refused the credentials or a right ({{op}})                   |
| `BucketConflictError`       | 409    | `ConflictError`            | Bucket {{connection}} already has an object of this key ({{op}})                    |
| `BucketFullError`           | 507    | `InsufficientStorageError` | Bucket {{connection}} has no room left ({{op}})                                     |
| `BucketInputError`          | 400    | `BadRequestError`          | Bucket {{connection}} refused the {{field}} of the call ({{op}})                    |
| `BucketNotFoundError`       | 500    | `BaseError`                | Bucket {{connection}} does not exist in the storage ({{op}})                        |
| `BucketObjectNotFoundError` | 404    | `NotFoundError`            | Bucket {{connection}} has no object of this key ({{op}})                            |
| `BucketObjectTooLargeError` | 413    | `ContentTooLargeError`     | Bucket {{connection}} has an object larger than {{maxBytes}} bytes to read ({{op}}) |
| `BucketQuotaError`          | 429    | `TooManyRequestsError`     | Bucket {{connection}} refused the request: a limit was reached ({{op}})             |
| `BucketRangeError`          | 416    | `RangeNotSatisfiableError` | Bucket {{connection}} cannot give this range of the object ({{op}})                 |
| `BucketReportedError`       | 500    | `BaseError`                | A bucket driver reported {{kind}}                                                   |
| `BucketStorageError`        | 500    | `BaseError`                | Bucket {{connection}} failed ({{op}})                                               |
| `BucketTimeoutError`        | 504    | `GatewayTimeoutError`      | Bucket {{connection}} did not finish the request in time ({{op}})                   |
| `BucketUnavailableError`    | 503    | `ServiceUnavailableError`  | Bucket {{connection}} is unavailable ({{op}})                                       |

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                              | Message                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------ |
| `leyyo.bucket.ambiguous-share`    | Several connections have the parameters of this bucket connection                    |
| `leyyo.bucket.create-request`     | \<driver> (\<name>) opens a client per request and cannot create its bucket at start |
| `leyyo.bucket.duplicate-name`     | A bucket of this name is already attached                                            |
| `leyyo.bucket.eager-request`      | \<driver> (\<name>) opens a client per request and cannot open at start (\<given>)   |
| `leyyo.bucket.invalid-name`       | A bucket name is kebab-case                                                          |
| `leyyo.bucket.invalid-options`    | The prefix of a bucket is a key / An option of the bucket is wrong                   |
| `leyyo.bucket.missing-options`    | A bucket setup needs .configure(...) before .attach()                                |
| `leyyo.bucket.no-links`           | This bucket cannot sign links                                                        |
| `leyyo.bucket.no-multipart`       | This bucket has no multipart uploads                                                 |
| `leyyo.bucket.no-size-binding`    | This bucket cannot bind the size of a link                                           |
| `leyyo.bucket.not-found`          | No bucket of this name                                                               |
| `leyyo.bucket.not-open`           | The native client exists once the bucket is open                                     |
| `leyyo.bucket.stream-create-only` | canOverwrite: false needs a text or bytes body, not a stream                         |
| `leyyo.bucket.unsupported-scope`  | \<driver> (\<name>) does not run with the connection scope \<scope>                  |
| `leyyo.bucket.wrong-class`        | The bucket of this name is of another class                                          |

## Literals

| Type                    | List                         | Values               |
| ----------------------- | ---------------------------- | -------------------- |
| `BucketConnectionScope` | `BucketConnectionScopeItems` | `process`, `request` |

<!-- lists:end -->
