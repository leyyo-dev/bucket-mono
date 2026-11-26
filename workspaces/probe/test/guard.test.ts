import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-probe', () => import('@leyyo/bucket-probe'));
