// The literals of the package get their FQNs here (the literal files hold only their
// lists): their texts are under these FQNs, and they are `literal` stereotypes.
import { defineLiteral } from '@leyyo/core';
import { S3VendorItems } from './s3-vendor.ts';

defineLiteral(S3VendorItems, 'leyyo.bucket.s3.S3Vendor');
