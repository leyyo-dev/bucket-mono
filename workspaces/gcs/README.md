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
import { GcsBucket } from '@leyyo/bucket-gcs';

const reports = GcsBucket.create('reports')
  .bucket({ name: 'prod-reports' })
  .gcs({ projectId: 'acme' }) // the Storage options; optional
  .attach();
```

`.gcs(...)` takes the options of `Storage` as they are (`projectId`, `keyFilename`,
`credentials`, `apiEndpoint`, ...); without credentials the library's default chain is used
(`GOOGLE_APPLICATION_CREDENTIALS`, workload identity, the metadata server). A stream is uploaded
as a resumable upload. `canOverwrite: false` is atomic (`ifGenerationMatch: 0`) for `put` and
`copy`. Links are V4 signed URLs; they need credentials with a private key (a service account
key, or the IAM `signBlob` permission), not the metadata server's token alone.
`requestTimeoutMs` of `.bucket(...)` replaces the `timeout` of `.gcs(...)`.
