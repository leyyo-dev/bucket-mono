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
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/bucket-azure

The Azure Blob Storage driver of `@leyyo/bucket`, on `@azure/storage-blob`. Applications import
`azure` and `azureIdentity` from `@leyyo/bucket-azure/sdk` and never install the libraries
themselves. The main entry does not re-export them: importing the driver loads no SDK, and the
driver loads it when its bucket opens.

**Breaking:** `azure` and `azureIdentity` no longer come from `@leyyo/bucket-azure`. A project that
imported them from there changes the import:

```ts
import { azure, azureIdentity } from '@leyyo/bucket-azure/sdk';
```

```ts
import { BUCKET_AZURE_CONFIG, BucketAzure } from '@leyyo/bucket-azure';

BucketAzure.configure(BUCKET_AZURE_CONFIG); // main: BUCKET_AZURE_*
BucketAzure.named('archive').configure(BUCKET_AZURE_CONFIG); // BUCKET_AZURE_ARCHIVE_*

BucketAzure.create('invoices')
  .configure({ name: 'invoices', url: 'https://velo.blob.core.windows.net' }) // Entra ID, DefaultAzureCredential
  .native({ retryOptions: { maxTries: 3 } }) // the pipeline options; optional
  .attach();
```

A bucket opens on its first call (see "When a connection opens" of `@leyyo/bucket`); its config
is still read and checked at start. `BUCKET_AZURE_EAGER=true` (or `eager: true`) opens it at start, as
`shouldCreate` does; `BUCKET_EAGER` wins over `eager`.

| Key                                                           | Option                                       |
| ------------------------------------------------------------- | -------------------------------------------- |
| `BUCKET_AZURE_NAME`                                           | `name` (the container)                       |
| `BUCKET_AZURE_CONNECTION_STRING`                              | `connectionString` (secret)                  |
| `BUCKET_AZURE_URL`                                            | `url` (secret, may hold a SAS)               |
| `BUCKET_AZURE_PREFIX`                                         | `prefix`                                     |
| `BUCKET_AZURE_SHOULD_CREATE`                                  | `shouldCreate`                               |
| `BUCKET_AZURE_EAGER`                                          | `eager`                                      |
| `BUCKET_AZURE_LINK_TTL_SECONDS`                               | `linkTtlSeconds`                             |
| `BUCKET_AZURE_REQUEST_TIMEOUT_MS`                             | `requestTimeoutMs`                           |
| `BUCKET_AZURE_TENANT_ID`, `_CLIENT_ID`, `_CLIENT_SECRET`, ... | the Entra ID options of `@leyyo/cloud-azure` |

A bucket named other than `main` reads `BUCKET_AZURE_{NAME}_*`. The Azure library reads no
variable of its own, so there are no aliases. The account is a `connectionString` (Azurite's is
`UseDevelopmentStorage=true`), or a `url`; the connection string wins when both are given, and
without either the bucket fails at open (`leyyo.bucket.azure.missing-account`). A `credential`
object for the `url` (an account key, a token credential of `@azure/identity`, anonymous) is given
only in the options; without it a `url` with a SAS is used as it is, any other with the Entra ID
options of `@leyyo/cloud-azure` (`BUCKET_AZURE_TENANT_ID`, `_CLIENT_ID`, `_CLIENT_SECRET`,
`_CLIENT_CERTIFICATE_PATH`, `_CLIENT_CERTIFICATE_PASSWORD`, `_FEDERATED_TOKEN_FILE`,
`_MANAGED_IDENTITY_CLIENT_ID`, `_AUTHORITY_HOST`), or `DefaultAzureCredential` (environment,
workload identity, managed identity) without a source. The bucket authenticates one way: a code
`credential`, a connection string, a SAS in the `url` or the Entra ID options; more than one is
`leyyo.bucket.azure.repeated-credential`. `.native(...)` takes
the client's pipeline options; `requestTimeoutMs` replaces their try timeout, with a warning.
Every request has a client-side limit of `requestTimeoutMs` (5 minutes by default, `0` none) until
its answer begins; the body of a download fails only when it stalls that long.

Objects are block blobs; a stream is uploaded in 8 MB blocks. `canOverwrite: false` is atomic
(`If-None-Match: *`) for `put` and `copy`. Links are SAS URLs: signed with the account key when
the client has one (a connection string with a key, or a `StorageSharedKeyCredential`), otherwise
with a user delegation key (the identity needs the `Storage Blob Delegator` role). An upload
through a link must send `x-ms-blob-type: BlockBlob`, and a SAS cannot hold it to the given
media type (`contentType` is not enforced on Azure), nor to a size: a SAS signs no request
header, so `canBindSize` is `false` and `signUrl` refuses `contentLengthBytes` with the developer
error `leyyo.bucket.no-size-binding`. Check the size of an upload afterwards (`stat`) or take it
through the application; `get` links answer with
`Content-Disposition: attachment` unless asked otherwise, so an uploaded HTML or SVG file is
downloaded, not rendered.

Multipart uploads (`startMultipart`, `putPart`, `completeMultipart`, `abortMultipart`) are blocks
(`Put Block`, then `Put Block List`), 1 byte to 4000 MiB a part, 50000 parts. Azure has no upload of
its own, and the uncommitted blocks of a blob belong to every writer of it, so an upload is the
folder `.leyyo-parts/<uuid>/` under the `prefix` of the connection: `upload.json` holds the key and
the headers of the object (its absence is an upload that is gone), and `data` takes the blocks. A
block id is the part number and the part's MD5, which Azure also checks the block against
(`Content-MD5`); it is hashed in slices with a turn of the event loop between them
(`bucketDigest.md5Of`). `completeMultipart` commits `data`, copies it to the key on the storage
(within `requestTimeoutMs`, as `copy`) and deletes the folder; one that failed can be called again.
`abortMultipart` deletes the folder. `list` never shows `.leyyo-parts/`.

An upload never completed nor aborted keeps `upload.json` (its uncommitted blocks go after 7 days):
add a lifecycle rule to the account that deletes block blobs with the prefix
`<container>/.leyyo-parts/` (`<container>/<prefix>/.leyyo-parts/`) after some days.

**Behaviour change (2026-12-25):** the blocks were staged on the target blob and the upload id carried the headers.
Two uploads of one key dropped each other's parts, a stream `put` of the key failed while an upload
was open, an abort removed nothing (bucket-t377, bucket-t300), and a client that held the upload id
could change the media type, the disposition and the metadata (bucket-t378). An upload started by an
older version is refused with `BucketInputError`; start it again.

A create-only `put` (`canOverwrite: false`) whose answer is lost on the network is sent again by the
Azure SDK and meets its own blob. It is known by a random token of the call in the blob's metadata,
`_leyyo_write` (bucket-t391): the put succeeds, and only another writer's blob is a
`BucketConflictError`. `stat` and `get` leave the token out; other tools show it. A create-only `copy` has no
token: read the object (`stat`) before you treat its conflict as another writer's.

**Behaviour change (2026-12-26):** before, such a put reported a conflict with the object it wrote itself.

Since 2026-12-02 (common-1660) a plain `http://` blob endpoint (`url`, or the `BlobEndpoint` or `DefaultEndpointsProtocol=http` of a connection string; `UseDevelopmentStorage=true` is Azurite on this machine) off loopback is refused when the bucket is attached, or at start for a config (`leyyo.core.transport.refused`): the request signatures and the objects would cross the network in plain text. A storage on this machine (`http://localhost:9000`, a `my-*` container) needs nothing; another one goes over `https://`, or states why plain text is safe: `insecure: { reason }` (`BUCKET_AZURE_INSECURE_REASON`) for this bucket, or `TRANSPORT_TRUSTED_HOSTS` with `TRANSPORT_TRUSTED_REASON` for a network behind a mesh doing mTLS. The SAS of a `url` is never shown in the report (bucket-t310).

<!-- lists:start -->

## Environment variables

| Key                                        | Type                 | Default    | Secret | Aliases |
| ------------------------------------------ | -------------------- | ---------- | ------ | ------- |
| `BUCKET_AZURE_NAME`                        | text                 | (required) |        |         |
| `BUCKET_AZURE_PREFIX`                      | text \| undefined    | (optional) |        |         |
| `BUCKET_AZURE_SHOULD_CREATE`               | boolean \| undefined | (optional) |        |         |
| `BUCKET_AZURE_EAGER`                       | boolean \| undefined | (optional) |        |         |
| `BUCKET_AZURE_LINK_TTL_SECONDS`            | integer \| undefined | (optional) |        |         |
| `BUCKET_AZURE_REQUEST_TIMEOUT_MS`          | integer \| undefined | (optional) |        |         |
| `BUCKET_AZURE_DOWNLOAD_IDLE_TIMEOUT_MS`    | integer \| undefined | (optional) |        |         |
| `BUCKET_AZURE_INSECURE_REASON`             | text \| undefined    | (optional) |        |         |
| `BUCKET_AZURE_TENANT_ID`                   | text \| undefined    | (optional) |        |         |
| `BUCKET_AZURE_CLIENT_ID`                   | text \| undefined    | (optional) |        |         |
| `BUCKET_AZURE_CLIENT_SECRET`               | text \| undefined    | (optional) | secret |         |
| `BUCKET_AZURE_CLIENT_CERTIFICATE_PATH`     | text \| undefined    | (optional) |        |         |
| `BUCKET_AZURE_CLIENT_CERTIFICATE_PASSWORD` | text \| undefined    | (optional) | secret |         |
| `BUCKET_AZURE_FEDERATED_TOKEN_FILE`        | text \| undefined    | (optional) |        |         |
| `BUCKET_AZURE_MANAGED_IDENTITY_CLIENT_ID`  | text \| undefined    | (optional) |        |         |
| `BUCKET_AZURE_AUTHORITY_HOST`              | text \| undefined    | (optional) |        |         |
| `BUCKET_AZURE_CONNECTION_STRING`           | text \| undefined    | (optional) | secret |         |
| `BUCKET_AZURE_URL`                         | text \| undefined    | (optional) | secret |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                     | Message                                                             |
| ---------------------------------------- | ------------------------------------------------------------------- |
| `leyyo.bucket.azure.missing-account`     | An Azure bucket needs a connection string or the URL of its account |
| `leyyo.bucket.azure.repeated-credential` | An Azure bucket takes one way to authenticate                       |

## Literals

The package defines no literals.

<!-- lists:end -->
