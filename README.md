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

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 monorepo

🟦 typescript

🟥 x-monorepo

# @leyyo/bucket-mono

Object storage of the Leyyo platform for Node.js: the bucket base and its drivers. A connection
is named, set up the same way for every storage, opens on its first call (at bootstrap when it is
eager or creates its bucket) and closes at shutdown, and is injected into services. Objects are written, read, listed, copied and deleted through one API,
signed links let a browser read or upload an object directly, and the errors of every library
come out as the same error classes. Each workspace versions on its own. The design is in
`docs/design.md`.

| Workspace | Folder                 | Package                   | What it is                                                         |
| --------- | ---------------------- | ------------------------- | ------------------------------------------------------------------ |
| base      | `workspaces/base`      | `@leyyo/bucket`           | the bucket base and the memory bucket                              |
| testing   | `workspaces/testing`   | `@leyyo/bucket-testing`   | the shared driver tests, on Vitest; a dev dependency of tests only |
| fs        | `workspaces/fs`        | `@leyyo/bucket-fs`        | a folder on a disk or NFS, links through the application           |
| sftp      | `workspaces/sftp`      | `@leyyo/bucket-sftp`      | the fs layout on an SFTP server, through `@leyyo/legacy-sftp`      |
| s3        | `workspaces/s3`        | `@leyyo/bucket-s3`        | the generic S3 driver; every vendor below builds on it             |
| aws       | `workspaces/aws`       | `@leyyo/bucket-aws`       | Amazon S3                                                          |
| minio     | `workspaces/minio`     | `@leyyo/bucket-minio`     | MinIO                                                              |
| ceph      | `workspaces/ceph`      | `@leyyo/bucket-ceph`      | Ceph RGW                                                           |
| garage    | `workspaces/garage`    | `@leyyo/bucket-garage`    | Garage                                                             |
| seaweedfs | `workspaces/seaweedfs` | `@leyyo/bucket-seaweedfs` | SeaweedFS                                                          |
| r2        | `workspaces/r2`        | `@leyyo/bucket-r2`        | Cloudflare R2                                                      |
| b2        | `workspaces/b2`        | `@leyyo/bucket-b2`        | Backblaze B2                                                       |
| wasabi    | `workspaces/wasabi`    | `@leyyo/bucket-wasabi`    | Wasabi                                                             |
| spaces    | `workspaces/spaces`    | `@leyyo/bucket-spaces`    | DigitalOcean Spaces                                                |
| gcs       | `workspaces/gcs`       | `@leyyo/bucket-gcs`       | Google Cloud Storage                                               |
| azure     | `workspaces/azure`     | `@leyyo/bucket-azure`     | Azure Blob Storage                                                 |
| gridfs    | `workspaces/gridfs`    | `@leyyo/bucket-gridfs`    | MongoDB GridFS, through `@leyyo/document-mongodb`; no links        |

A driver loads its SDK only when its bucket opens, and re-exports it only from its `/sdk` entry
(`@leyyo/bucket-s3/sdk`, `@leyyo/bucket-gcs/sdk`, `@leyyo/bucket-azure/sdk`), never from its main
one (bucket-t281, bucket-t283).

## Commands

| Command                    | What it does                                                           |
| -------------------------- | ---------------------------------------------------------------------- |
| `npm run check`            | typecheck, lint, format check, knip and the tests                      |
| `npm run build`            | builds every workspace into its `dist/`                                |
| `npm test`                 | runs the tests; a server's suite runs only when its variable is set    |
| `npm run test:dist`        | runs the tests against the built `dist/` output                        |
| `npm run fix`              | formats and fixes lint problems                                        |
| `leyyo commit "<message>"` | commits everything, raising the version of every workspace when needed |
| `leyyo publish`            | pushes, tests, builds and publishes every workspace the registry lacks |
