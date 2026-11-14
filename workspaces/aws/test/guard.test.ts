import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-aws', () => import('@leyyo/bucket-aws'));
