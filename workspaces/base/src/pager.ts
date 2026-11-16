import type { BucketListItem, BucketListRequest, BucketListResult } from './base.ts';

/**
 * Lists keys the way object storages do, for drivers that hold every key themselves (the memory
 * bucket, the file system): by prefix, grouped under a delimiter, in pages with a cursor.
 */
export interface BucketPager {
  /**
   * A page of `items` (in any order, full keys) for the request; the cursor is the last key or
   * group of the page, so a group is never split between pages.
   */
  page(items: Iterable<BucketListItem>, request: BucketListRequest): BucketListResult;
  /**
   * The group of a key under the delimiter of the request, ending with it (`a/b/` of `a/b/c`
   * under `/`), or `undefined` when the key has none past the prefix.
   */
  groupOf(key: string, request: BucketListRequest): string | undefined;
  /**
   * The token a page starts after: the last key or group of the previous page, decoded from the
   * cursor of the request; `undefined` without a cursor.
   */
  afterOf(request: BucketListRequest): string | undefined;
}

class BucketPagerImpl implements BucketPager {
  page(items: Iterable<BucketListItem>, request: BucketListRequest): BucketListResult {
    const after = this.afterOf(request);
    const groups = new Set<string>();
    const entries: { token: string; item?: BucketListItem }[] = [];
    for (const item of items) {
      if (!item.key.startsWith(request.prefix)) {
        continue;
      }
      const group = this.groupOf(item.key, request);
      if (group === undefined) {
        entries.push({ token: item.key, item });
      } else if (!groups.has(group)) {
        groups.add(group);
        entries.push({ token: group });
      }
    }
    entries.sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
    const rest = after === undefined ? entries : entries.filter((e) => e.token > after);
    const page = rest.slice(0, request.limit);
    const last = page.at(-1);
    return {
      items: page.flatMap((e) => (e.item === undefined ? [] : [e.item])),
      prefixes: page.flatMap((e) => (e.item === undefined ? [e.token] : [])),
      ...(rest.length > page.length && last !== undefined
        ? { cursor: Buffer.from(last.token).toString('base64url') }
        : {}),
    };
  }

  groupOf(key: string, request: BucketListRequest): string | undefined {
    if (request.delimiter === undefined) {
      return undefined;
    }
    const index = key.indexOf(request.delimiter, request.prefix.length);
    return index < 0 ? undefined : key.slice(0, index + request.delimiter.length);
  }

  afterOf(request: BucketListRequest): string | undefined {
    return request.cursor === undefined
      ? undefined
      : Buffer.from(request.cursor, 'base64url').toString();
  }
}

/** Lists keys for drivers that hold every key themselves. */
export const bucketPager: BucketPager = new BucketPagerImpl();
