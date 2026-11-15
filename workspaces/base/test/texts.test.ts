import { describe, expect, it } from 'vitest';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketInputError,
  BucketNotFoundError,
  BucketObjectNotFoundError,
  BucketObjectTooLargeError,
  BucketQuotaError,
  BucketRangeError,
  BucketReportedError,
  BucketStorageError,
  BucketTimeoutError,
  BucketUnavailableError,
} from '@leyyo/bucket';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class has an en text (the leyyo `txt` rule); the package has no literals.
const texts = en as Record<string, Record<string, string> | undefined>;

describe('[2.1] en texts', () => {
  it('[2.1.1] every error class has a text', () => {
    const errors = texts['leyyo.bucket.error'] ?? {};
    const classes = [
      BucketAuthenticationError,
      BucketConflictError,
      BucketInputError,
      BucketNotFoundError,
      BucketObjectNotFoundError,
      BucketObjectTooLargeError,
      BucketQuotaError,
      BucketRangeError,
      BucketReportedError,
      BucketStorageError,
      BucketTimeoutError,
      BucketUnavailableError,
    ];
    for (const cls of classes) {
      expect(errors[cls.name], cls.name).toBeTypeOf('string');
    }
    expect(Object.keys(errors).sort()).toEqual(classes.map((c) => c.name).sort());
  });

  it('[2.1.2] the texts name the bucket as the other data sources name theirs', () => {
    const errors = texts['leyyo.bucket.error'] ?? {};
    for (const [name, text] of Object.entries(errors)) {
      expect(text, name).not.toContain('BucketBase');
    }
    expect(errors['BucketUnavailableError']).toBe('Bucket {{bucket}} is unavailable ({{op}})');
  });
});
