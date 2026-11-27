import type * as ClientS3 from '@aws-sdk/client-s3';
import type * as LibStorage from '@aws-sdk/lib-storage';
import type * as Presigner from '@aws-sdk/s3-request-presigner';

/**
 * The modules of the AWS SDK the S3 driver uses, loaded on their first use (the client when a
 * bucket opens, the multipart upload on the first stream, the presigner on the first link): an
 * application whose bucket never opens never loads them.
 */
interface S3Sdk {
  /** `@aws-sdk/client-s3`. */
  client(): Promise<typeof ClientS3>;
  /** `@aws-sdk/lib-storage`. */
  storage(): Promise<typeof LibStorage>;
  /** `@aws-sdk/s3-request-presigner`. */
  presigner(): Promise<typeof Presigner>;
}

class S3SdkImpl implements S3Sdk {
  private _client: Promise<typeof ClientS3> | undefined;
  private _storage: Promise<typeof LibStorage> | undefined;
  private _presigner: Promise<typeof Presigner> | undefined;

  client(): Promise<typeof ClientS3> {
    this._client ??= import('@aws-sdk/client-s3');
    return this._client;
  }

  storage(): Promise<typeof LibStorage> {
    this._storage ??= import('@aws-sdk/lib-storage');
    return this._storage;
  }

  presigner(): Promise<typeof Presigner> {
    this._presigner ??= import('@aws-sdk/s3-request-presigner');
    return this._presigner;
  }
}

/** The modules of the AWS SDK the S3 driver uses, loaded on their first use. */
export const s3Sdk: S3Sdk = new S3SdkImpl();
