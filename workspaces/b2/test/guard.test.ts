import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-b2', () => import('@leyyo/bucket-b2'));
