import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-seaweedfs', () => import('@leyyo/bucket-seaweedfs'));
