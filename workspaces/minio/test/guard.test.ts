import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-minio', () => import('@leyyo/bucket-minio'));
