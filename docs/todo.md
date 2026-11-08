# Later

- **Real servers.** The S3 drivers have run on local MinIO, Garage, SeaweedFS and Ceph RGW only
  (Ceph not since the vendor packages, 2026-11-08), GCS on fake-gcs-server only, Azure on Azurite
  only. Run the suites of `@leyyo/bucket-aws` (`BUCKET_AWS_NAME`, `_REGION`), `-r2`, `-b2`,
  `-wasabi` and `-spaces` (their `BUCKET_{VENDOR}_*` keys) with accounts, a GCS bucket with a
  service account (`GOOGLE_APPLICATION_CREDENTIALS` also runs the link tests) and an Azure storage
  account (also once with `url` and a token credential, for the user delegation links).
- **Atomic put on the other vendors.** Wasabi, DigitalOcean Spaces, Ceph and B2 are not known to
  keep `If-None-Match: *` on a put. When a run shows that one does, override `hasConditionalPut`
  in its package, so its `canOverwrite: false` becomes atomic without the check first.
- **`canOverwrite: false` with a stream.** It is refused (`leyyo.bucket.stream-create-only`)
  because the multipart upload of S3 has no `If-None-Match`; GCS and Azure could do it.
- **Azure batch delete.** `deleteMany` deletes blob by blob (100 at a time); the Blob Batch API
  sends 256 in one request but Azurite does not have it.
- **Multipart limits.** A stream upload to S3 uses the 5 MB parts of `Upload`, so an object ends
  at about 50 GB (10 000 parts); Azure uses 8 MB blocks (about 400 GB). A
  `.bucket({ partSizeBytes })` option when an application needs more.
- **CDN.** Links point at the storage itself; a CDN in front of public objects (signed CDN URLs)
  is not in the first phase.
- **GridFS driver.** `@leyyo/bucket-gridfs` in `workspaces/gridfs`, storing objects in MongoDB
  through `GridFSBucket` of the `mongodb` driver (255 KB chunks in `{prefix}.files` /
  `{prefix}.chunks`, streams and range reads). Meant for small installations that already run
  MongoDB and want no separate object storage, not as the main store. It has no presigned links
  (downloads go through the service) and no conditional put; runs the shared suite with
  `MONGO_URL` against `my-mongo`. Decided 2026-11-08, to start later.
- **SFTP driver** (put on hold 2026-11-08). `@leyyo/bucket-sftp`, `BucketSftp extends BucketFs`
  with an SFTP implementation of `BucketFsFiles`: the same rules and layout, `BUCKET_SFTP_*`
  (`host`, `port`, `user`, `password`, `privateKey`, `passphrase`, `root`), atomic rename through
  `posix-rename@openssh.com`, `requireMount` not applying. Local server: `atmoz/sftp` is amd64 only;
  `lscr.io/linuxserver/openssh-server` runs on arm64.
