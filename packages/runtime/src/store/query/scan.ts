export const FEED_SCAN_LIMIT = 2000;

export function scanPage<T>(options: {
  candidates: T[];
  limit: number;
  key: (row: T) => number;
  matches: (row: T) => boolean;
}) {
  const items: T[] = [];
  let scanned = 0;
  let last: number | null = null;

  for (const row of options.candidates) {
    if (scanned === FEED_SCAN_LIMIT) {
      break;
    }

    scanned++;
    last = options.key(row);

    if (options.matches(row)) {
      items.push(row);
    }

    if (items.length >= options.limit) {
      break;
    }
  }

  const hasMore = options.candidates.length > scanned;

  return {
    items,
    next: hasMore ? last : null,
    scanned,
    hasMore,
  };
}
