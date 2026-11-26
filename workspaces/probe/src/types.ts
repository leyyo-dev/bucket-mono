import type { AnyClass } from '@leyyo/core';
import type { FileProbe } from '@leyyo/bucket-upload';

/** The size of an image in pixels; what could not be read is missing. */
export interface ImageSize {
  width?: number;
  height?: number;
}

/** What ffprobe read of a video; what could not be read is missing. */
export interface VideoInfo {
  durationSeconds?: number;
  width?: number;
  height?: number;
}

/** Options of `fileProber.video`. */
export interface VideoProbeOptions {
  /** The ffprobe command; `ffprobe` (from `PATH`) by default. */
  ffprobePath?: string;
  /** How long ffprobe may run; 30 seconds by default. */
  timeoutMs?: number;
}

/** Content as a scanner reads it: the bytes, or a stream of them. */
export type ScanContent = Uint8Array | AsyncIterable<Uint8Array>;

/** What scans content for viruses; `scanners` of `@leyyo/scanner` by default. */
export interface ContentScanner {
  /** Scans the content; its result is checked by `@IsVirusFree` of `@leyyo/scanner`. */
  scan(content: ScanContent): Promise<unknown>;
}

/** A file to check with `fileProber.check`. */
export interface ProbeSource {
  /** The first bytes of the file (`fileProber.headBytes`), or all of it when it is smaller. */
  head: Uint8Array;
  sizeBytes: number;
  /** The name the client gave; checked only when the class has a `name` field. */
  name?: string;
  /**
   * The whole content, read once per scan: the bytes, or a function giving them (`bucket.read(key)`)
   * or opening a new stream of them. Needed when the class asks for a virus scan.
   */
  content?: Uint8Array | (() => AsyncIterable<Uint8Array> | Promise<Uint8Array>);
  /**
   * A path or a short-lived address ffprobe reads. Needed when the class has a `durationSeconds`
   * field and the file is a video or an audio file.
   */
  location?: string;
}

/** Options of `fileProber.check`. */
export interface ProbeCheckOptions extends VideoProbeOptions {
  /** The scanner of `@IsVirusFree`; `scanners` of `@leyyo/scanner` by default. */
  scanner?: ContentScanner;
}

/**
 * Reads what a file is from its content, never from what the client declares: the media type from
 * its magic bytes, the size of an image from its header, the duration of a video with ffprobe.
 */
export interface FileProber {
  /** How many first bytes of a file `mediaType` and `imageSize` need: 512 KiB. */
  readonly headBytes: number;
  /**
   * The media type from the magic bytes of the first bytes (`file-type`); an SVG, which has none,
   * from its start; `application/octet-stream` when it is unknown.
   */
  mediaType(head: Uint8Array): Promise<string>;
  /** The size of an image from its header (`image-size`); empty when it is not an image it reads. */
  imageSize(head: Uint8Array): ImageSize;
  /**
   * The duration and the size of a video or an audio file, read by ffprobe from a path or an
   * address (a short-lived link of the bucket); empty when ffprobe cannot read it.
   * @throws {DeveloperError} `leyyo.bucket.ffprobe-missing` when the ffprobe command is not found.
   */
  video(source: string, options?: VideoProbeOptions): Promise<VideoInfo>;
  /** The media type and, for an image, its size, as `FileProbe` for the validators of `@leyyo/bucket-upload`. */
  probe(head: Uint8Array, sizeBytes: number): Promise<FileProbe>;
  /**
   * Reads what the rules of a class need from the content, then checks it with them
   * (`parseInput`): the media type and an image's size always, a video's duration when the class
   * has a `durationSeconds` field, a virus scan when a field has `@IsVirusFree` (its result goes
   * into that field). Nothing a rule does not ask for is read, and nothing is taken from what the
   * client declared.
   * @throws {ValidationError} when a rule fails.
   * @throws {DeveloperError} `leyyo.bucket.probe-content-missing` (a scan without `content`),
   * `leyyo.bucket.probe-location-missing` (a duration without `location`),
   * `leyyo.bucket.scanner-missing` (a scan without a scanner and without `@leyyo/scanner`).
   */
  check<T>(type: AnyClass, source: ProbeSource, options?: ProbeCheckOptions): Promise<T>;
}
