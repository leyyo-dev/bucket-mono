import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-gridfs', () => import('@leyyo/bucket-gridfs'));
