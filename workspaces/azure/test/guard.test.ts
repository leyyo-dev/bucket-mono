import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-azure', () => import('@leyyo/bucket-azure'));
