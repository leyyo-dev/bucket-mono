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

 ░████████ ░███████  ░███████
░██    ░██░██    ░██░██
░██    ░██░██        ░███████
░██   ░███░██    ░██       ░██
 ░█████░██ ░███████  ░███████
       ░██
 ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 bucket
🟩 storage
🟩 object-storage
🟩 gcs
🟩 google-cloud
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/bucket-gcs

The Google Cloud Storage driver of `@leyyo/bucket`, on `@google-cloud/storage`. Applications
import `gcs` from `@leyyo/bucket-gcs/sdk` and never install the library themselves. The main entry
does not re-export it: importing the driver loads no SDK, and the driver loads it when its bucket
opens.

**Breaking:** `gcs` no longer comes from `@leyyo/bucket-gcs`. A project that imported it from there
changes the import:

```ts
import { gcs } from '@leyyo/bucket-gcs/sdk';
```

```ts
import { BUCKET_GCS_CONFIG, BucketGcs } from '@leyyo/bucket-gcs';

BucketGcs.configure(BUCKET_GCS_CONFIG); // main: BUCKET_GCS_*
BucketGcs.named('reports').configure(BUCKET_GCS_CONFIG); // BUCKET_GCS_REPORTS_*

BucketGcs.create('avatars')
  .configure({ name: 'prod-avatars', projectId: 'velo' }) // the options, no environment
  .native({ retryOptions: { maxRetries: 5 } }) // the Storage options; optional
  .attach();

BucketGcs.create('exports')
  .configure({
    name: 'velo-exports',
    impersonateServiceAccount: 'exports@velo.iam.gserviceaccount.com',
  })
  .attach();
```

A bucket opens on its first call (see "When a connection opens" of `@leyyo/bucket`); its config
is still read and checked at start. `BUCKET_GCS_EAGER=true` (or `eager: true`) opens it at start, as
`shouldCreate` does; `BUCKET_EAGER` wins over `eager`.

| Key                                      | Alias                   | Option                      |
| ---------------------------------------- | ----------------------- | --------------------------- |
| `BUCKET_GCS_NAME`                        |                         | `name` (required)           |
| `BUCKET_GCS_PROJECT_ID`                  | `GOOGLE_CLOUD_PROJECT`  | `projectId`                 |
| `BUCKET_GCS_API_ENDPOINT`                | `STORAGE_EMULATOR_HOST` | `apiEndpoint`               |
| `BUCKET_GCS_CREDENTIALS_JSON`            |                         | `credentialsJson`           |
| `BUCKET_GCS_IMPERSONATE_SERVICE_ACCOUNT` |                         | `impersonateServiceAccount` |
| `BUCKET_GCS_PREFIX`                      |                         | `prefix`                    |
| `BUCKET_GCS_SHOULD_CREATE`               |                         | `shouldCreate`              |
| `BUCKET_GCS_EAGER`                       |                         | `eager`                     |
| `BUCKET_GCS_LINK_TTL_SECONDS`            |                         | `linkTtlSeconds`            |
| `BUCKET_GCS_REQUEST_TIMEOUT_MS`          |                         | `requestTimeoutMs`          |

A bucket named other than `main` reads `BUCKET_GCS_{NAME}_*`. `.native(...)` takes the options of
`Storage` other than `projectId` and `apiEndpoint` (`authClient`, `credentials`, `retryOptions`,
...); the options win over it, with a warning. The login: an `authClient` or `credentials` of
`.native(...)` when given; else the credentials of `@leyyo/cloud-gcp` when the options name a
source: `credentialsJson` (secret; a service account key or a Workload Identity Federation
configuration) or `impersonateServiceAccount` (acted as with the JSON or the default chain);
else the library's default chain (`GOOGLE_APPLICATION_CREDENTIALS`, workload identity, the
metadata server). A key file is not an option, since the library deprecates `keyFilename`: name
it with `GOOGLE_APPLICATION_CREDENTIALS`, or put its content into `BUCKET_GCS_CREDENTIALS_JSON`.
A JSON that is not an object fails `connect` with `leyyo.cloud.gcp.invalid-credentials`. An `apiEndpoint` without a
scheme (`localhost:4443`, how `STORAGE_EMULATOR_HOST` is often written) is reached over `http://`,
and the client goes to it also when `STORAGE_EMULATOR_HOST` names another endpoint.

A stream is uploaded as a resumable upload. `canOverwrite: false` is atomic
(`ifGenerationMatch: 0`) for `put` and `copy`.

A create-only write whose answer is lost and that the SDK sends again meets its own object. It is
known by a random token of the call in the object's metadata, `leyyo-write` (bucket-t366): it is
left out of what `stat` and `get` give, but other tools and older versions of this package show it.
**Behaviour change (2026-12-25):** the content decided before, so a write counted as done when another
writer had stored the same bytes: two winners.

Links are V4 signed URLs; they need credentials with
a private key (a service account key, or the IAM `signBlob` permission), not the metadata server's
token alone. A `put` link with `contentLengthBytes` signs `x-goog-content-length-range: <n>,<n>`,
which GCS checks against the body; the uploader sends that header as it is (with the
`Content-Type`), else the signature fails. `requestTimeoutMs` replaces the `timeout` of `.native(...)`
(5 minutes by default, `0` none): every request has that long to answer, a `put` of bytes and a part
included; a streamed upload fails when the storage takes no bytes, or does not answer after the last
one, for that long, and the body of a download when it stalls that long.

**Behaviour change (2026-12-24):** the limit works. Before, the library dropped it on Node.js, so a
storage that did not answer held `ping`, `stat`, `list`, `put`, `delete` and the parts for ever; now
they fail with `BucketTimeoutError` (bucket-t353, bucket-t354). Raise `requestTimeoutMs` when a `put`
of bytes or a part takes longer than 5 minutes, or give a stream. The library takes no signal for a
request, so one that timed out may still take effect on the storage (a `put`, a `delete`), and its
socket stays open until the storage or the network ends it.

`get` reads the bytes of the generation its metadata was read from, so an overwrite in between
never pairs the old size and etag with the new bytes; that read fails with
`BucketObjectNotFoundError` instead (the old generation is gone), and a retry reads the new one (bucket-t157).

A create-only `put` of bytes whose answer is lost and that the library sends again meets its own
object: it counts as done when the MD5 of the object is that of its bytes (bucket-t366).

Multipart uploads (`startMultipart`, `putPart`, `completeMultipart`, `abortMultipart`) compose
part objects, so parts are taken in any order and from any process, as on S3. An upload is the
folder `.leyyo-parts/<uuid>/` under the `prefix` of the connection: `upload.json` holds the key and
the headers of the object (its absence is an upload that is gone), and each part is an object
`<number>-<tag>`, the tag being the part's entity tag: the first 32 hex characters of the SHA-256
of its bytes, hashed off the event loop (`bucketDigest.tagOf`; a part written before 2026-12-23
has its MD5 there and completes as it is). `completeMultipart` checks the parts
against the folder (a part missing or of another size is refused), composes them in the order of
their numbers, 32 per compose request and chained for more (each step into an object of the folder
that the next step starts with), and the last compose writes the key with the content type,
disposition, cache-control and metadata of `startMultipart`; then it deletes the folder.
`abortMultipart` deletes the folder. `list` never shows `.leyyo-parts/`, neither its objects nor the
prefix (bucket-t304). `partLimits`: 1 byte to 5 TiB a part, at most 10000 parts (a completion makes at most 323
compose calls). An upload id that this driver did not make is `BucketInputError`; a part for an
upload that is gone is `BucketObjectNotFoundError`.

An upload never completed nor aborted keeps its parts. Add a lifecycle rule to the bucket that
deletes them after some days:

```json
{ "action": { "type": "Delete" }, "condition": { "age": 7, "matchesPrefix": [".leyyo-parts/"] } }
```

With a `prefix`, the folder is `<prefix>/.leyyo-parts/`; name that in `matchesPrefix`. The
emulator `ly-fake-gcs` (fake-gcs-server) composes with the headers of the destination, so the
suite runs on it.

Since 2026-12-02 (common-1660) a plain `http://` `apiEndpoint` (a `host:port` emulator host is plain HTTP) off loopback is refused when the bucket is attached, or at start for a config (`leyyo.core.transport.refused`): the request signatures and the objects would cross the network in plain text. A storage on this machine (`http://localhost:9000`, a `my-*` container) needs nothing; another one goes over `https://`, or states why plain text is safe: `insecure: { reason }` (`BUCKET_GCS_INSECURE_REASON`) for this bucket, or `TRANSPORT_TRUSTED_HOSTS` with `TRANSPORT_TRUSTED_REASON` for a network behind a mesh doing mTLS.

<!-- lists:start -->

## Environment variables

| Key                                      | Type                 | Default    | Secret | Aliases                 |
| ---------------------------------------- | -------------------- | ---------- | ------ | ----------------------- |
| `BUCKET_GCS_NAME`                        | text                 | (required) |        |                         |
| `BUCKET_GCS_PREFIX`                      | text \| undefined    | (optional) |        |                         |
| `BUCKET_GCS_SHOULD_CREATE`               | boolean \| undefined | (optional) |        |                         |
| `BUCKET_GCS_EAGER`                       | boolean \| undefined | (optional) |        |                         |
| `BUCKET_GCS_LINK_TTL_SECONDS`            | integer \| undefined | (optional) |        |                         |
| `BUCKET_GCS_REQUEST_TIMEOUT_MS`          | integer \| undefined | (optional) |        |                         |
| `BUCKET_GCS_DOWNLOAD_IDLE_TIMEOUT_MS`    | integer \| undefined | (optional) |        |                         |
| `BUCKET_GCS_INSECURE_REASON`             | text \| undefined    | (optional) |        |                         |
| `BUCKET_GCS_PROJECT_ID`                  | text \| undefined    | (optional) |        | `GOOGLE_CLOUD_PROJECT`  |
| `BUCKET_GCS_CREDENTIALS_JSON`            | text \| undefined    | (optional) | secret |                         |
| `BUCKET_GCS_IMPERSONATE_SERVICE_ACCOUNT` | text \| undefined    | (optional) |        |                         |
| `BUCKET_GCS_API_ENDPOINT`                | text \| undefined    | (optional) |        | `STORAGE_EMULATOR_HOST` |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
