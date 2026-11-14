import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-gcs', () => import('@leyyo/bucket-gcs'));
