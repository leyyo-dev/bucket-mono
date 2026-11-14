import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-wasabi', () => import('@leyyo/bucket-wasabi'));
