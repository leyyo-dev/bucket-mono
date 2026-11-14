import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-r2', () => import('@leyyo/bucket-r2'));
