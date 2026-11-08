import { describe, expect, it, vi } from 'vitest';
import { packageGuard, type DeveloperError } from '@leyyo/core';
import '@leyyo/bucket-ceph';

describe('[1.1] one copy per process', () => {
  it('[1.1.1] the key is set on globalThis under the shared symbol', () => {
    expect((globalThis as Record<symbol, unknown>)[Symbol.for('@leyyo/bucket-ceph/registry')]).toBe(
      true,
    );
    expect(packageGuard.has('@leyyo/bucket-ceph')).toBe(true);
  });

  it('[1.1.2] importing the package again throws a duplicate-package error with its name', async () => {
    vi.resetModules();
    packageGuard.$testReset('@leyyo/core');
    const error = await import('@leyyo/bucket-ceph').then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((error as DeveloperError).code).toBe('leyyo.core.package.duplicate');
    expect((error as DeveloperError).params['packageName']).toBe('@leyyo/bucket-ceph');
  });
});
