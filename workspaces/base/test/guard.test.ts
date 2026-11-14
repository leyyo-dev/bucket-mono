import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket', () => import('@leyyo/bucket'));
