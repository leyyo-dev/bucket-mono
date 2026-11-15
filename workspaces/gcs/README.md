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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/bucket-gcs

The Google Cloud Storage driver of `@leyyo/bucket`, on `@google-cloud/storage`. Applications
import `gcs` from here and never install the library themselves.

```ts
import { BUCKET_GCS_CONFIG, BucketGcs } from '@leyyo/bucket-gcs';

BucketGcs.configure(BUCKET_GCS_CONFIG); // main: BUCKET_GCS_*
BucketGcs.named('reports').configure(BUCKET_GCS_CONFIG); // BUCKET_GCS_REPORTS_*

BucketGcs.create('avatars')
  .configure({ name: 'prod-avatars', projectId: 'acme' }) // the options, no environment
  .native({ retryOptions: { maxRetries: 5 } }) // the Storage options; optional
  .attach();
```

| Key                             | Alias                   | Option             |
| ------------------------------- | ----------------------- | ------------------ |
| `BUCKET_GCS_NAME`               |                         | `name` (required)  |
| `BUCKET_GCS_PROJECT_ID`         | `GOOGLE_CLOUD_PROJECT`  | `projectId`        |
| `BUCKET_GCS_API_ENDPOINT`       | `STORAGE_EMULATOR_HOST` | `apiEndpoint`      |
| `BUCKET_GCS_PREFIX`             |                         | `prefix`           |
| `BUCKET_GCS_SHOULD_CREATE`      |                         | `shouldCreate`     |
| `BUCKET_GCS_LINK_TTL_SECONDS`   |                         | `linkTtlSeconds`   |
| `BUCKET_GCS_REQUEST_TIMEOUT_MS` |                         | `requestTimeoutMs` |

A bucket named other than `main` reads `BUCKET_GCS_{NAME}_*`. `.native(...)` takes the options of
`Storage` other than `projectId` and `apiEndpoint` (`authClient`, `credentials`, `retryOptions`,
...); the options win over it, with a warning. Without credentials the library's default chain is
used (`GOOGLE_APPLICATION_CREDENTIALS`, workload identity, the metadata server); the credentials
file is not an option, since the library deprecates `keyFilename`. An `apiEndpoint` without a
scheme (`localhost:4443`, how `STORAGE_EMULATOR_HOST` is often written) is reached over `http://`,
and the client goes to it also when `STORAGE_EMULATOR_HOST` names another endpoint.

A stream is uploaded as a resumable upload. `canOverwrite: false` is atomic
(`ifGenerationMatch: 0`) for `put` and `copy`. Links are V4 signed URLs; they need credentials with
a private key (a service account key, or the IAM `signBlob` permission), not the metadata server's
token alone. `requestTimeoutMs` replaces the `timeout` of `.native(...)`: the library's idle limit of
a request (5 minutes by default, `0` none). A resumable upload fails when the storage takes no bytes,
or does not answer after the last one, for that long.
`get` reads the bytes of the generation its metadata was read from, so an overwrite in between
never pairs the old size and etag with the new bytes; that read fails with
`BucketObjectNotFoundError` instead (the old generation is gone), and a retry reads the new one.

<!-- lists:start -->

## Environment variables

| Key                             | Type                 | Default    | Secret | Aliases                 |
| ------------------------------- | -------------------- | ---------- | ------ | ----------------------- |
| `BUCKET_GCS_NAME`               | text                 | (required) |        |                         |
| `BUCKET_GCS_PREFIX`             | text \| undefined    | (optional) |        |                         |
| `BUCKET_GCS_SHOULD_CREATE`      | boolean \| undefined | (optional) |        |                         |
| `BUCKET_GCS_LINK_TTL_SECONDS`   | integer \| undefined | (optional) |        |                         |
| `BUCKET_GCS_REQUEST_TIMEOUT_MS` | integer \| undefined | (optional) |        |                         |
| `BUCKET_GCS_PROJECT_ID`         | text \| undefined    | (optional) |        | `GOOGLE_CLOUD_PROJECT`  |
| `BUCKET_GCS_API_ENDPOINT`       | text \| undefined    | (optional) |        | `STORAGE_EMULATOR_HOST` |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
