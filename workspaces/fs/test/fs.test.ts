import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { buckets } from '@leyyo/bucket';
import { bucketSuite } from '@leyyo/bucket/testing';
import { FsBucket } from '@leyyo/bucket-fs';

const root = await mkdtemp(join(tmpdir(), 'leyyo-bucket-fs-'));
const secret = 'a-test-secret-of-at-least-32-characters';
let main: FsBucket | undefined;

afterAll(async () => {
  buckets.$testReset();
  await rm(root, { recursive: true, force: true });
});

// A link is answered the way the application's route would: checked, then read or written.
bucketSuite(1, {
  attach: (name, prefix) => {
    const bucket = FsBucket.create(name)
      .bucket({ name: 'suite', prefix, shouldCreate: true })
      .fs({ root, link: { baseUrl: 'https://files.example.com/suite', secret } })
      .attach();
    main ??= bucket;
    return bucket;
  },
  fetchLink: async (url, init) => {
    const bucket = main;
    if (bucket === undefined) {
      return { status: 500, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
    }
    const checked = bucket.checkLink(url, init.method === 'GET' ? 'get' : 'put');
    if (checked === undefined) {
      return { status: 403, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
    }
    if (init.method === 'PUT') {
      await bucket.put(checked.key, init.body ?? new Uint8Array(), {
        ...(checked.contentType === undefined ? {} : { contentType: checked.contentType }),
      });
      return { status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
    }
    const bytes = await bucket.read(checked.key);
    return { status: 200, arrayBuffer: () => Promise.resolve(bytes.slice().buffer) };
  },
});
