<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
░██                           ░██                  ░██        ░████
░██                           ░██                  ░██       ░██
░████████ ░██    ░██ ░███████ ░██    ░██░███████░████████ ░████████░███████
░██    ░██░██    ░██░██    ░██░██   ░██░██    ░██  ░██░██████░██  ░██
░██    ░██░██    ░██░██       ░███████ ░█████████  ░██       ░██   ░███████
░███   ░██░██   ░███░██    ░██░██   ░██░██         ░██       ░██         ░██
░██░█████  ░█████░██ ░███████ ░██    ░██░███████    ░████    ░██   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 bucket
🟩 storage
🟩 object-storage
🟩 file-system
🟩 fs

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/bucket-fs

The file system driver of `@leyyo/bucket`: a folder on a disk or a network file system (NFS,
SMB) as a bucket, the classic file server. It needs no library.

```ts
import { FsBucket } from '@leyyo/bucket-fs';

const files = FsBucket.create('files')
  .bucket({ name: 'uploads', shouldCreate: true })
  .fs({ root: '/var/data', link: { baseUrl: 'https://files.example.com/uploads', secret } })
  .attach();
```

Every key is a file under `<root>/<bucket>`, written into `<root>/.leyyo-tmp` and renamed into
place, so a reader never sees half a file. Its media type, headers and metadata are a JSON file
under `<root>/.leyyo-meta`; a file put there by other means is an object too, typed
`application/octet-stream`. A key cannot be both a file and a folder (`a` and `a/b`): the second
write is `BucketConflictError`. `native` gives the three folders.

## Links

There is no server to sign for, so links point at a route of the application and carry an HMAC
signature of `secret` (at least 32 characters, the same on every pod). The route checks them and
answers with `get` or `put`:

```ts
const link = files.checkLink(request.url, request.method === 'PUT' ? 'put' : 'get');
if (link === undefined) {
  // answer 403
}
```

`checkLink` gives the key and what the link allows (`contentType` for an upload,
`contentDisposition` for a download), or `undefined` when the path, the method, the signature or
the time is wrong. Without `.fs({ link })`, `hasLinks` is `false` and `signUrl` is refused.
