import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/bucket-sftp', () => import('@leyyo/bucket-sftp'));
