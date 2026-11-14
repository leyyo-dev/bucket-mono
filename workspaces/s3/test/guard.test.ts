import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-s3', () => import('@leyyo/bucket-s3'));
