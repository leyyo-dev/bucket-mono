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
is named, set up the same way for every storage, opens at bootstrap and closes at shutdown, and
is injected into services. Objects are written, read, listed, copied and deleted through one API,
signed links let a browser read or upload an object directly, and the errors of every library
come out as the same error classes. All workspaces share one version. The design is in
`docs/design.md`.

| Workspace | Folder             | Package               | What it is                                                     |
| --------- | ------------------ | --------------------- | -------------------------------------------------------------- |
| base      | `workspaces/base`  | `@leyyo/bucket`       | the bucket base, the memory bucket and the shared driver tests |
| fs        | `workspaces/fs`    | `@leyyo/bucket-fs`    | a folder on a disk or NFS, links through the application       |
| s3        | `workspaces/s3`    | `@leyyo/bucket-s3`    | AWS S3, MinIO, Ceph, Garage, SeaweedFS, R2, B2, Wasabi, Spaces |
| gcs       | `workspaces/gcs`   | `@leyyo/bucket-gcs`   | Google Cloud Storage                                           |
| azure     | `workspaces/azure` | `@leyyo/bucket-azure` | Azure Blob Storage                                             |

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
