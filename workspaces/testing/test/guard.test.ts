import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-testing', () => import('@leyyo/bucket-testing'));
