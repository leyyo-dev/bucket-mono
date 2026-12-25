import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  BucketAuthenticationError,
  BucketConflictError,
  BucketInputError,
  BucketFullError,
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

// Every exported error class and literal value has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[bucket-t103] every error class has a text', () => {
    const errors = texts['leyyo.bucket.error'] ?? {};
    const classes = [
      BucketAuthenticationError,
      BucketConflictError,
      BucketInputError,
      BucketFullError,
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
      assert.equal(typeof errors[cls.name], 'string', cls.name);
    }
    testMatch.same(Object.keys(errors).sort(), classes.map((c) => c.name).sort());
  });

  test('[bucket-t104] the texts name the bucket as the other data sources name theirs', () => {
    const errors = texts['leyyo.bucket.error'] ?? {};
    for (const [name, text] of Object.entries(errors)) {
      assert.ok(!text.includes('BucketBase'), name);
    }
    assert.equal(errors['BucketUnavailableError'], 'Bucket {{connection}} is unavailable ({{op}})');
  });
});
