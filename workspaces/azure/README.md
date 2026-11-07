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

 ░██████  ░█████████░██    ░██░██░████░███████
      ░██      ░███ ░██    ░██░███   ░██    ░██
 ░███████    ░███   ░██    ░██░██    ░█████████
░██   ░██  ░███     ░██   ░███░██    ░██
 ░█████░██░█████████ ░█████░██░██     ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 bucket
🟩 storage
🟩 object-storage
🟩 azure
🟩 blob

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/bucket-azure

The Azure Blob Storage driver of `@leyyo/bucket`, on `@azure/storage-blob`. Applications import
`azure` and `azureIdentity` from here and never install the libraries themselves.

```ts
import { AzureBucket } from '@leyyo/bucket-azure';

const invoices = AzureBucket.create('invoices')
  .bucket({ name: 'invoices' }) // the container
  .azure({ url: 'https://acme.blob.core.windows.net' }) // DefaultAzureCredential
  .attach();

const local = AzureBucket.create('local')
  .bucket({ name: 'invoices', shouldCreate: true })
  .azure({ connectionString }) // e.g. Azurite's
  .attach();
```

`.azure(...)` takes either a `connectionString` or a `url` with an optional `credential` (an
account key, a token credential of `@azure/identity`, anonymous); without one
`DefaultAzureCredential` is used (environment, workload identity, managed identity). `pipeline`
passes the client's pipeline options; `requestTimeoutMs` of `.bucket(...)` becomes its try
timeout.

Objects are block blobs; a stream is uploaded in 8 MB blocks. `canOverwrite: false` is atomic
(`If-None-Match: *`) for `put` and `copy`. Links are SAS URLs: signed with the account key when
the client has one, otherwise with a user delegation key (the identity needs the
`Storage Blob Delegator` role). An upload through a link must send `x-ms-blob-type: BlockBlob`,
and Azure does not hold it to the given media type.
