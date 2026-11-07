# Later

- **Real servers.** S3 has run on local MinIO, Garage, SeaweedFS and Ceph RGW only, GCS on
  fake-gcs-server only, Azure on Azurite only. Run the suites against AWS S3, Cloudflare R2 and Backblaze B2 (`S3_URL`, `S3_VENDOR`,
  `S3_REGION`), a GCS bucket with a service account (`GCS_URL`, `GCS_PROJECT`,
  `GOOGLE_APPLICATION_CREDENTIALS`, which also runs the link tests) and an Azure storage account
  (`AZURE_STORAGE_CONNECTION_STRING`; also once with `url` and a token credential, for the user
  delegation links).
- **The other S3 presets.** Wasabi and DigitalOcean Spaces have a preset that no test has run
  against (no local container; they need an account). When a run shows that one of them, Ceph or
  B2 keeps `If-None-Match: *` on a put, add it to `CONDITIONAL_PUT` of the s3 driver, so its
  `canOverwrite: false` becomes atomic without the check first.
- **`canOverwrite: false` with a stream.** It is refused (`leyyo.bucket.stream-create-only`)
  because the multipart upload of S3 has no `If-None-Match`; GCS and Azure could do it.
- **Azure batch delete.** `deleteMany` deletes blob by blob (100 at a time); the Blob Batch API
  sends 256 in one request but Azurite does not have it.
- **Multipart limits.** A stream upload to S3 uses the 5 MB parts of `Upload`, so an object ends
  at about 50 GB (10 000 parts); Azure uses 8 MB blocks (about 400 GB). A
  `.bucket({ partSizeBytes })` option when an application needs more.
- **CDN.** Links point at the storage itself; a CDN in front of public objects (signed CDN URLs)
  is not in the first phase.
