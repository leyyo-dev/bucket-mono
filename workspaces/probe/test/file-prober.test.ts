import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Readable } from 'node:stream';
import { DeveloperError, Field, ValidationError } from '@leyyo/core';
import { MediaTypeIn } from '@leyyo/bucket-upload';
import { fileProber } from '@leyyo/bucket-probe';
import { IsVirusFree, scanners } from '@leyyo/scanner';
import { EICAR, ScannerMemory } from '@leyyo/scanner/testing';

/** A PNG of 1 × 1 pixels. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** The header of a GIF of 2 × 3 pixels. */
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([2, 0, 3, 0, 0, 0, 0])]);

describe('fileProber', () => {
  test('[bucket-t248] finds the media type from the magic bytes, not from a name or a declaration', async () => {
    assert.equal(await fileProber.mediaType(PNG), 'image/png');
    assert.equal(await fileProber.mediaType(GIF), 'image/gif');
    assert.equal(await fileProber.mediaType(Buffer.from('%PDF-1.7\n')), 'application/pdf');
    assert.equal(await fileProber.mediaType(Buffer.from('just text')), 'application/octet-stream');
  });

  test('[bucket-t249] reads an SVG from its start, also with an XML declaration', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    assert.equal(await fileProber.mediaType(Buffer.from(svg)), 'image/svg+xml');
    assert.equal(
      await fileProber.mediaType(Buffer.from(`<?xml version="1.0"?>\n<!-- logo -->\n${svg}`)),
      'image/svg+xml',
    );
    assert.equal(
      await fileProber.mediaType(Buffer.from('<?xml version="1.0"?><a/>')),
      'application/xml',
    );
  });

  test('[bucket-t250] reads the size of an image from its header; nothing from other content', () => {
    assert.deepEqual(fileProber.imageSize(PNG), { width: 1, height: 1 });
    assert.deepEqual(fileProber.imageSize(GIF), { width: 2, height: 3 });
    assert.deepEqual(fileProber.imageSize(Buffer.from('nope')), {});
  });

  test('[bucket-t251] probe gives a FileProbe, with the size only for images', async () => {
    assert.deepEqual(await fileProber.probe(PNG, PNG.length), {
      mediaType: 'image/png',
      sizeBytes: PNG.length,
      width: 1,
      height: 1,
    });
    assert.deepEqual(await fileProber.probe(Buffer.from('%PDF-1.7\n'), 9), {
      mediaType: 'application/pdf',
      sizeBytes: 9,
    });
    assert.equal(fileProber.headBytes, 512 * 1024);
  });

  test('[bucket-t252] a missing ffprobe is a developer error; output it cannot read is empty', async () => {
    await assert.rejects(
      fileProber.video('/tmp/a.mp4', { ffprobePath: '/nonexistent/ffprobe' }),
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.bucket.ffprobe-missing',
    );
    // node answers `-v` with its version, which is no ffprobe output
    assert.deepEqual(await fileProber.video('/tmp/a.mp4', { ffprobePath: process.execPath }), {});
  });
});

/** The message of `@IsVirusFree` for an infected file. */
const INFECTED_MESSAGE = 'Contains a virus';

/** The memory scanner of `@leyyo/scanner`, attached and open as `main`. */
async function openScanner(): Promise<ScannerMemory> {
  const scanner = ScannerMemory.create().configure({}).attach();
  await scanner.connect();
  return scanner;
}

class Avatar {
  @Field('string') @MediaTypeIn({ allow: ['image/png'] }) mediaType!: string;
  @Field('number') sizeBytes!: number;
  @Field('number') width!: number;
  @Field('number') height!: number;
}

class SafeAvatar extends Avatar {
  @Field('unknown') @IsVirusFree() scan: unknown;
}

describe('fileProber.check', () => {
  afterEach(() => {
    scanners.$testReset();
  });

  test('[bucket-t253] reads the type and the size from the content and checks them with the class', async () => {
    const avatar = await fileProber.check<Avatar>(Avatar, { head: PNG, sizeBytes: PNG.length });
    assert.equal(avatar.mediaType, 'image/png');
    assert.equal(avatar.width, 1);
    await assert.rejects(
      fileProber.check(Avatar, { head: GIF, sizeBytes: GIF.length }),
      ValidationError,
    );
  });

  test('[bucket-t254] scans only when a field asks for it, and puts the result into that field', async () => {
    const scanner = await openScanner();
    await fileProber.check(Avatar, { head: PNG, sizeBytes: PNG.length, content: PNG });
    assert.equal(scanner.native.scans, 0);
    // without options.scanner: `scanners` of @leyyo/scanner, loaded on demand
    const safe = await fileProber.check<SafeAvatar>(SafeAvatar, {
      head: PNG,
      sizeBytes: PNG.length,
      content: PNG,
    });
    assert.deepEqual(safe.scan, { verdict: 'clean', threats: [], engines: ['main'] });
    assert.equal(scanner.native.scans, 1);
  });

  test('[bucket-t255] an infected file fails, also when the content comes as a stream', async () => {
    const evil = Buffer.concat([PNG, Buffer.from(EICAR, 'latin1')]);
    const scanner = await openScanner();
    const stream = (): AsyncIterable<Uint8Array> =>
      Readable.from([evil.subarray(0, 10), evil.subarray(10)]);
    await assert.rejects(
      fileProber.check(
        SafeAvatar,
        { head: evil, sizeBytes: evil.length, content: stream },
        { scanner },
      ),
      (e: unknown) => e instanceof ValidationError && e.items[0]?.message === INFECTED_MESSAGE,
    );
    assert.equal(scanner.native.scans, 1);
  });

  test('[bucket-t256] a scan without content, or with no scanner attached, is a developer error', async () => {
    await assert.rejects(
      fileProber.check(SafeAvatar, { head: PNG, sizeBytes: PNG.length }),
      (e: unknown) =>
        e instanceof DeveloperError && e.code === 'leyyo.bucket.probe-content-missing',
    );
    await assert.rejects(
      fileProber.check(SafeAvatar, { head: PNG, sizeBytes: PNG.length, content: PNG }),
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.scanner.none-attached',
    );
  });

  test('[bucket-t257] a duration is read only when the class has durationSeconds, and needs a location', async () => {
    class Clip {
      @Field('string') mediaType!: string;
      @Field('number') sizeBytes!: number;
      @Field('number') durationSeconds!: number;
    }
    // an MP4 header: ftyp box
    const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');
    await assert.rejects(
      fileProber.check(Clip, { head: mp4, sizeBytes: mp4.length }),
      (e: unknown) =>
        e instanceof DeveloperError && e.code === 'leyyo.bucket.probe-location-missing',
    );
    await assert.rejects(
      fileProber.check(
        Clip,
        { head: mp4, sizeBytes: mp4.length, location: '/tmp/a.mp4' },
        {
          ffprobePath: '/nonexistent/ffprobe',
        },
      ),
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.bucket.ffprobe-missing',
    );
  });
});
