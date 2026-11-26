import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-upload', () => import('@leyyo/bucket-upload'));
