import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-garage', () => import('@leyyo/bucket-garage'));
