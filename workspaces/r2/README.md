<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
░██                           ░██                  ░██           ░██████
░██                           ░██                  ░██          ░██   ░██
░████████ ░██    ░██ ░███████ ░██    ░██░███████░████████    ░██░████ ░██
░██    ░██░██    ░██░██    ░██░██   ░██░██    ░██  ░██░██████░███ ░█████
░██    ░██░██    ░██░██       ░███████ ░█████████  ░██       ░██ ░██
░███   ░██░██   ░███░██    ░██░██   ░██░██         ░██       ░██░██
░██░█████  ░█████░██ ░███████ ░██    ░██░███████    ░████    ░██░████████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 bucket
🟩 storage
🟩 object-storage
🟩 s3
🟩 cloudflare
🟩 r2
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/bucket-r2

The Cloudflare R2 driver of the Leyyo bucket base: a bucket of Cloudflare R2 on the S3 API, built on
`@leyyo/bucket-s3` (its code, its AWS SDK). Cloudflare R2 keeps `If-None-Match: *`, so `put` with `canOverwrite: false` is atomic.

```ts
import { BUCKET_R2_CONFIG, BucketR2 } from '@leyyo/bucket-r2';

BucketR2.configure(BUCKET_R2_CONFIG); // BUCKET_R2_*
BucketR2.create('avatars')
  .configure({ name: 'avatars', endpoint, accessKeyId, secretAccessKey })
  .attach();
```

`.configure(...)` takes `name` (the bucket in the storage), `endpoint` (required), `region`,
`accessKeyId`, `secretAccessKey`, `forcePathStyle` and the options every bucket has (`prefix`,
`shouldCreate`, `eager`, `linkTtlSeconds`, `requestTimeoutMs`); `.native(...)` the client options of the
AWS SDK. Without an access key the SDK's default chain gives the credentials.

Since 2026-12-02 (common-1660) a plain `http://` `endpoint` off loopback is refused when the bucket is attached, or at start for a config (`leyyo.core.transport.refused`): the request signatures and the objects would cross the network in plain text. A storage on this machine (`http://localhost:9000`, a `my-*` container) needs nothing; another one goes over `https://`, or states why plain text is safe: `insecure: { reason }` (`BUCKET_R2_INSECURE_REASON`) for this bucket, or `TRANSPORT_TRUSTED_HOSTS` with `TRANSPORT_TRUSTED_REASON` for a network behind a mesh doing mTLS.

<!-- lists:start -->

## Environment variables

| Key                                  | Type                 | Default    | Secret | Aliases |
| ------------------------------------ | -------------------- | ---------- | ------ | ------- |
| `BUCKET_R2_NAME`                     | text                 | (required) |        |         |
| `BUCKET_R2_PREFIX`                   | text \| undefined    | (optional) |        |         |
| `BUCKET_R2_SHOULD_CREATE`            | boolean \| undefined | (optional) |        |         |
| `BUCKET_R2_EAGER`                    | boolean \| undefined | (optional) |        |         |
| `BUCKET_R2_LINK_TTL_SECONDS`         | integer \| undefined | (optional) |        |         |
| `BUCKET_R2_REQUEST_TIMEOUT_MS`       | integer \| undefined | (optional) |        |         |
| `BUCKET_R2_DOWNLOAD_IDLE_TIMEOUT_MS` | integer \| undefined | (optional) |        |         |
| `BUCKET_R2_INSECURE_REASON`          | text \| undefined    | (optional) |        |         |
| `BUCKET_R2_ENDPOINT`                 | text \| undefined    | (optional) |        |         |
| `BUCKET_R2_REGION`                   | text \| undefined    | (optional) |        |         |
| `BUCKET_R2_ACCESS_KEY_ID`            | text \| undefined    | (optional) | secret |         |
| `BUCKET_R2_SECRET_ACCESS_KEY`        | text \| undefined    | (optional) | secret |         |
| `BUCKET_R2_FORCE_PATH_STYLE`         | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
