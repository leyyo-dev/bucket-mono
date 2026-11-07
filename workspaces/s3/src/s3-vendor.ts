// samet-define:literal
const ITEMS = [
  'aws',
  'minio',
  'ceph',
  'garage',
  'seaweedfs',
  'r2',
  'b2',
  'wasabi',
  'spaces',
] as const;
/**
 * The storage behind the S3 API, for its preset: AWS S3, MinIO, Ceph RGW, Garage, SeaweedFS,
 * Cloudflare R2, Backblaze B2, Wasabi or DigitalOcean Spaces.
 */
export type S3Vendor = (typeof ITEMS)[number];
/** The storages `.vendor(...)` has a preset for. */
export const S3VendorItems: readonly [S3Vendor, ...S3Vendor[]] = ITEMS;
