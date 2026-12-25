<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
░██                           ░██                  ░██                  ░██████
░██                           ░██                  ░██                 ░██   ░██
░████████ ░██    ░██ ░███████ ░██    ░██░███████░████████     ░███████       ░██
░██    ░██░██    ░██░██    ░██░██   ░██░██    ░██  ░██░██████░██         ░█████
░██    ░██░██    ░██░██       ░███████ ░█████████  ░██        ░███████       ░██
░███   ░██░██   ░███░██    ░██░██   ░██░██         ░██              ░██░██   ░██
░██░█████  ░█████░██ ░███████ ░██    ░██░███████    ░████     ░███████  ░██████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 bucket
🟩 storage
🟩 object-storage
🟩 s3
🟩 aws
🟩 minio
🟩 r2
🟩 b2
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/bucket-s3

The S3 driver of `@leyyo/bucket`, on the AWS SDK v3: the generic driver for an S3-compatible
storage that has no package of its own, and the code every vendor package builds on. Applications
import `s3`, `Upload` and `getSignedUrl` from `@leyyo/bucket-s3/sdk` and never install the SDK
themselves. The main entry does not re-export them: importing the driver (or a vendor) loads no
SDK, and the driver loads it when its bucket opens (the multipart upload on the first stream, the
presigner on the first link).

**Breaking:** `s3`, `Upload` and `getSignedUrl` no longer come from `@leyyo/bucket-s3`. A project
that imported them from there changes the import:

```ts
import { s3, Upload, getSignedUrl } from '@leyyo/bucket-s3/sdk';
```

```ts
import { BUCKET_S3_CONFIG, BucketS3 } from '@leyyo/bucket-s3';

BucketS3.configure(BUCKET_S3_CONFIG); // BUCKET_S3_*
BucketS3.create('avatars')
  .configure({ name: 'avatars', endpoint: 'https://s3.velo.example', accessKeyId, secretAccessKey })
  .native({ maxAttempts: 5 }) // the S3Client's own options; optional
  .attach();
```

A bucket opens on its first call (see "When a connection opens" of `@leyyo/bucket`); its config
is still read and checked at start. `BUCKET_S3_EAGER=true` (or `eager: true`) opens it at start, as
`shouldCreate` does; `BUCKET_EAGER` wins over `eager`.

`.configure(...)` takes `name` (the bucket in the storage), `endpoint` (required here), `region`
(`us-east-1` when missing), `accessKeyId`, `secretAccessKey`, `forcePathStyle` and the options every
bucket has; without an access key the SDK's default chain gives the credentials. The keys reach
the client through `@leyyo/cloud-aws`, which `@leyyo/bucket-aws` also uses for profiles, roles and
web identities; half a key pair fails at connect (`leyyo.cloud.aws.partial-credentials`), and
`accessKeyId` is a secret like `secretAccessKey`. `.native(...)`
takes the rest of the `S3Client` config; the options win over it, with a warning.
`requestTimeoutMs` replaces a `requestHandler` of `.native(...)`: it limits the connect and a socket
that stays idle (5 minutes by default, `0` none), so a stalled storage fails with
`BucketTimeoutError` and a long transfer that keeps moving is never cut (bucket-t196, bucket-t194). It is also the total
limit of every other call (head, list, copy, delete, a put of bytes, a get up to its headers): a
storage that trickles an answer fails it with `BucketTimeoutError` too, and the connection stays up.

Each vendor has its own package, class and keys, built on `BucketS3` (`dsr.5.7`: its config is its
own, with no fallback). A vendor sets what its storage needs, and may get more of its own later:

| Package                   | Class             | Keys                 | Preset                                           | Atomic `put` |
| ------------------------- | ----------------- | -------------------- | ------------------------------------------------ | ------------ |
| `@leyyo/bucket-aws`       | `BucketAws`       | `BUCKET_AWS_*`       | none; `endpoint` optional, `AWS_*` aliases       | yes          |
| `@leyyo/bucket-minio`     | `BucketMinio`     | `BUCKET_MINIO_*`     | path-style, `us-east-1`                          | yes          |
| `@leyyo/bucket-ceph`      | `BucketCeph`      | `BUCKET_CEPH_*`      | path-style, `us-east-1`, checksums when required | no           |
| `@leyyo/bucket-garage`    | `BucketGarage`    | `BUCKET_GARAGE_*`    | path-style, `garage`, checksums when required    | no           |
| `@leyyo/bucket-seaweedfs` | `BucketSeaweedfs` | `BUCKET_SEAWEEDFS_*` | path-style, `us-east-1`, checksums when required | yes          |
| `@leyyo/bucket-r2`        | `BucketR2`        | `BUCKET_R2_*`        | `auto`, checksums when required                  | yes          |
| `@leyyo/bucket-b2`        | `BucketB2`        | `BUCKET_B2_*`        | checksums when required                          | no           |
| `@leyyo/bucket-wasabi`    | `BucketWasabi`    | `BUCKET_WASABI_*`    | checksums when required                          | no           |
| `@leyyo/bucket-spaces`    | `BucketSpaces`    | `BUCKET_SPACES_*`    | checksums when required                          | no           |
| `@leyyo/bucket-s3`        | `BucketS3`        | `BUCKET_S3_*`        | `us-east-1`, checksums when required             | no           |

The SDK's default CRC32 checksums break several S3-compatible storages, hence "checksums when
required". A stream is uploaded in parts (`Upload`), bytes in one request. `put` with
`canOverwrite: false` is atomic (`If-None-Match: *`) where the table says so; elsewhere (Garage
ignores the header, the others are not known to keep it) it checks the target first. `copy` is
atomic on AWS and SeaweedFS (`hasConditionalCopy`); elsewhere, also on MinIO and R2, it checks the
target first. Where it only checks, of writers racing for one new key more than one can win, and the
first such call logs a warning; `isPutCreateAtomic` and `isCopyCreateAtomic` tell it in code.

A create-only write whose answer is lost and that the SDK sends again meets its own object. It is
known by a random token of the call in the object's metadata, `leyyo-write` (bucket-t365): it is
left out of what `stat` and `get` give, but other tools and older versions of this package show it. A copy, and a write whose metadata has no room for the token (2048
bytes), fail with `BucketConflictError` then, though the object is there. **Behaviour change
(2026-12-25):** the entity tag decided before, so a write counted as done when another writer had
stored the same bytes: two winners.

Links are presigned URLs; a `put` link signs the `Content-Type`, so an upload of
another media type is refused, and with `contentLengthBytes` the `Content-Length` too, so an
upload of another size is refused (MinIO, Garage and SeaweedFS checked on their containers; AWS
checks every signed header; Ceph, R2, B2, Wasabi and Spaces are not checked yet). `get` gives the body as a web `ReadableStream`, as every
driver does (`nodeStream()` for a Node.js `Readable`): the SDK's Node.js stream is converted, and
the web `ReadableStream` or `Blob` it answers with on its fetch handler (edge runtimes) is taken as
it is; a body of another kind fails with `BucketStorageError`. A stream given to `put` reaches
the multipart upload (`Upload`) as a Node.js stream.

`startMultipart`, `putPart`, `completeMultipart` and `abortMultipart` are S3's own multipart
upload (`CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`,
`AbortMultipartUpload`) on every vendor, with S3's limits (`partLimits`: 5 MiB to 5 GiB a part
but the last, 10000 parts); checked on MinIO. An upload that is gone is `BucketObjectNotFoundError`
(`NoSuchUpload`), a part S3 does not have `BucketInputError` with `reason: 'unknown-part'`. A
completion that fails with `InternalError` asks `ListParts` once: the Ceph Object Gateway answers
so for an upload that was aborted, and a 404 there is the same `BucketObjectNotFoundError`. R2
takes parts of one size but the last. A bucket lifecycle rule (`AbortIncompleteMultipartUpload`)
removes the parts of uploads nobody completed or aborted.

A driver of its own (a subclass) overrides three protected getters: `preset` (the client options
the storage needs), `hasConditionalPut` and `isEndpointRequired`.

What the storages do differently, and the driver cannot change:

- SeaweedFS takes `application/octet-stream` as no media type and sniffs the content: text written
  without a `contentType` comes back as `text/plain; charset=utf-8`. Any other type is kept.
- Ceph RGW takes a host name it does not know as a bucket name (`localhost` included); give the
  endpoint as an IP address or the RGW's `rgw_dns_name`.
- The first writes to a new SeaweedFS bucket wait while it creates its volumes.

Since 2026-12-02 (common-1660) a plain `http://` `endpoint` off loopback is refused when the bucket is attached, or at start for a config (`leyyo.core.transport.refused`): the request signatures and the objects would cross the network in plain text. A storage on this machine (`http://localhost:9000`, a `my-*` container) needs nothing; another one goes over `https://`, or states why plain text is safe: `insecure: { reason }` (`BUCKET_S3_INSECURE_REASON`) for this bucket, or `TRANSPORT_TRUSTED_HOSTS` with `TRANSPORT_TRUSTED_REASON` for a network behind a mesh doing mTLS.

<!-- lists:start -->

## Environment variables

| Key                                  | Type                 | Default    | Secret | Aliases |
| ------------------------------------ | -------------------- | ---------- | ------ | ------- |
| `BUCKET_S3_NAME`                     | text                 | (required) |        |         |
| `BUCKET_S3_PREFIX`                   | text \| undefined    | (optional) |        |         |
| `BUCKET_S3_SHOULD_CREATE`            | boolean \| undefined | (optional) |        |         |
| `BUCKET_S3_EAGER`                    | boolean \| undefined | (optional) |        |         |
| `BUCKET_S3_LINK_TTL_SECONDS`         | integer \| undefined | (optional) |        |         |
| `BUCKET_S3_REQUEST_TIMEOUT_MS`       | integer \| undefined | (optional) |        |         |
| `BUCKET_S3_DOWNLOAD_IDLE_TIMEOUT_MS` | integer \| undefined | (optional) |        |         |
| `BUCKET_S3_INSECURE_REASON`          | text \| undefined    | (optional) |        |         |
| `BUCKET_S3_ENDPOINT`                 | text \| undefined    | (optional) |        |         |
| `BUCKET_S3_REGION`                   | text \| undefined    | (optional) |        |         |
| `BUCKET_S3_ACCESS_KEY_ID`            | text \| undefined    | (optional) | secret |         |
| `BUCKET_S3_SECRET_ACCESS_KEY`        | text \| undefined    | (optional) | secret |         |
| `BUCKET_S3_FORCE_PATH_STYLE`         | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                           | Message                                     |
| ------------------------------ | ------------------------------------------- |
| `leyyo.bucket.invalid-options` | An S3-compatible storage needs its endpoint |

## Literals

The package defines no literals.

<!-- lists:end -->
