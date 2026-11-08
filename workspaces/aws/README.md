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

 ░██████ ░██    ░██    ░██ ░███████
      ░██░██    ░██    ░██░██
 ░███████ ░██  ░████  ░██  ░███████
░██   ░██  ░██░██ ░██░██         ░██
 ░█████░██  ░███   ░███    ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 bucket
🟩 storage
🟩 object-storage
🟩 s3
🟩 aws
🟩 s3

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/bucket-aws

The AWS S3 driver of the Leyyo bucket base: a bucket of Amazon S3 itself on the S3 API, built on
`@leyyo/bucket-s3` (its code, its AWS SDK). AWS S3 keeps `If-None-Match: *`, so `put` with `canOverwrite: false` is atomic.

```ts
import { BUCKET_AWS_CONFIG, BucketAws } from '@leyyo/bucket-aws';

BucketAws.create().configure(BUCKET_AWS_CONFIG).attach(); // BUCKET_AWS_*
BucketAws.create('avatars').configure({ name: 'prod-avatars', region: 'eu-central-1' }).attach();
```

`.configure(...)` takes `name` (the bucket in the storage), `region`,
`accessKeyId`, `secretAccessKey`, `forcePathStyle` and the options every bucket has (`prefix`,
`shouldCreate`, `linkTtlSeconds`, `requestTimeoutMs`); `.native(...)` the client options of the
AWS SDK. Without an access key the SDK's default chain gives the credentials.

<!-- lists:start -->

## Environment variables

| Key                             | Type                 | Default    | Secret | Aliases                                   |
| ------------------------------- | -------------------- | ---------- | ------ | ----------------------------------------- |
| `BUCKET_AWS_NAME`               | text                 | (required) |        |                                           |
| `BUCKET_AWS_PREFIX`             | text \| undefined    | (optional) |        |                                           |
| `BUCKET_AWS_SHOULD_CREATE`      | boolean \| undefined | (optional) |        |                                           |
| `BUCKET_AWS_LINK_TTL_SECONDS`   | integer \| undefined | (optional) |        |                                           |
| `BUCKET_AWS_REQUEST_TIMEOUT_MS` | integer \| undefined | (optional) |        |                                           |
| `BUCKET_AWS_ENDPOINT`           | text \| undefined    | (optional) |        | `AWS_ENDPOINT_URL_S3`, `AWS_ENDPOINT_URL` |
| `BUCKET_AWS_REGION`             | text \| undefined    | (optional) |        | `AWS_REGION`                              |
| `BUCKET_AWS_ACCESS_KEY_ID`      | text \| undefined    | (optional) |        |                                           |
| `BUCKET_AWS_SECRET_ACCESS_KEY`  | text \| undefined    | (optional) | secret |                                           |
| `BUCKET_AWS_FORCE_PATH_STYLE`   | boolean \| undefined | (optional) |        |                                           |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
