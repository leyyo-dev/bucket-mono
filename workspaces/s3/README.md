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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/bucket-s3

The S3 driver of `@leyyo/bucket`, on the AWS SDK v3: AWS S3 and every S3-compatible storage.
Applications import `s3`, `Upload` and `getSignedUrl` from here and never install the SDK
themselves.

```ts
import { S3Bucket } from '@leyyo/bucket-s3';

const avatars = S3Bucket.create('avatars')
  .bucket({ name: 'prod-avatars' })
  .s3({ endpoint: 'http://minio:9000', credentials: { accessKeyId, secretAccessKey } }) // S3Client's config
  .vendor('minio')
  .attach();
```

`.s3(...)` takes the `S3Client` config as it is; without `credentials` the SDK's default chain is
used (environment, profile, instance or pod role). `.vendor(...)` picks a preset that fills what
`.s3(...)` leaves out; every vendor other than `aws` needs an `endpoint`:

| Vendor      | Storage             | Preset                                           |
| ----------- | ------------------- | ------------------------------------------------ |
| `aws`       | AWS S3 (default)    | none                                             |
| `minio`     | MinIO               | path-style, `us-east-1`                          |
| `ceph`      | Ceph RGW            | path-style, `us-east-1`, checksums when required |
| `garage`    | Garage              | path-style, `garage`, checksums when required    |
| `seaweedfs` | SeaweedFS           | path-style, `us-east-1`, checksums when required |
| `r2`        | Cloudflare R2       | `auto`, checksums when required                  |
| `b2`        | Backblaze B2        | checksums when required                          |
| `wasabi`    | Wasabi              | checksums when required                          |
| `spaces`    | DigitalOcean Spaces | checksums when required                          |

The SDK's default CRC32 checksums break several S3-compatible storages, hence "checksums when
required". A stream is uploaded in parts (`Upload`), bytes in one request. `put` with
`canOverwrite: false` is atomic (`If-None-Match: *`) on AWS, MinIO, SeaweedFS and R2; on the other
vendors (Garage ignores the header) it checks the target first, and so does `copy` everywhere.
Links are presigned URLs. `requestTimeoutMs` of `.bucket(...)` replaces a `requestHandler` of
`.s3(...)`.

What the storages do differently, and the driver cannot change:

- SeaweedFS takes `application/octet-stream` as no media type and sniffs the content: text written
  without a `contentType` comes back as `text/plain; charset=utf-8`. Any other type is kept.
- Ceph RGW takes a host name it does not know as a bucket name (`localhost` included); give the
  endpoint as an IP address or the RGW's `rgw_dns_name`.
- The first writes to a new SeaweedFS bucket wait while it creates its volumes.
