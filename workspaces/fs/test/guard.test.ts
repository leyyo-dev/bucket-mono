import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-fs', () => import('@leyyo/bucket-fs'));
