import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BucketConfig`. */
export const BUCKET_CONFIG = FQN.of('BucketConfig');

/**
 * The settings of every bucket connection of the process, `BUCKET_*`: operations force the open at
 * start without code. It wins over the same key of a connection's own config (`BUCKET_S3_EAGER`)
 * and over its `.configure(...)`.
 */
@Config(BUCKET_CONFIG, { prefix: 'BUCKET' })
export class BucketConfig {
  /**
   * `BUCKET_EAGER`: `true` opens every bucket connection at start, `false` leaves every one for its
   * first call (the memory bucket too); when unset each connection's own `eager` decides (off by
   * default, on for the memory bucket). A connection with `shouldCreate` opens at start either way.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
