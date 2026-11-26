# Workspaces

- @leyyo/bucket (base)
- @leyyo/bucket-fs
- @leyyo/bucket-sftp (the fs layout over SFTP, on @leyyo/legacy-sftp)
- @leyyo/bucket-s3 (the generic S3 driver; every vendor below builds on it)
- @leyyo/bucket-aws (Amazon S3)
- @leyyo/bucket-minio
- @leyyo/bucket-ceph (Ceph RGW)
- @leyyo/bucket-garage
- @leyyo/bucket-seaweedfs
- @leyyo/bucket-r2 (Cloudflare R2)
- @leyyo/bucket-b2 (Backblaze B2)
- @leyyo/bucket-wasabi
- @leyyo/bucket-spaces (DigitalOcean Spaces)
- @leyyo/bucket-gcs
- @leyyo/bucket-azure
- @leyyo/bucket-gridfs (MongoDB GridFS, on @leyyo/document-mongodb)
- @leyyo/bucket-upload (validators of uploaded files: names, media types, image sizes)
- @leyyo/bucket-probe (the media type, image size and video duration read from the content)
