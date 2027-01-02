import {
  DEFAULT_PAGE_SIZE,
  type EventSummaryView,
  type GlobalLogsPage,
  type LogSummaryView,
} from "@loopy/contract";
import type { QueryFunctionContext } from "@tanstack/react-query";
import type { ApiQuery } from "../../backend/backend";
import { pendingEvents } from "./apply";

type Row = LogSummaryView | EventSummaryView;

type Page<T extends Row> = Omit<GlobalLogsPage, "items"> & { items: T[] };

type Filters = Pick<ApiQuery<"globalLogs">, "after" | "before" | "limit" | "status">;

function cursor(row: Row) {
  return "id" in row ? row.id : row.sequence;
}

/**
 * Ask for one more row than the stream announced. Its overlap with the cached head
 * proves the new rows fit. Gaps, pruning and sparse scans require a full page because
 * only the server knows how far it scanned. A status change can rewrite older matches.
 */
export function feedReader<T extends Row>(
  query: Filters,
  live: boolean,
  read: (limit: number, signal: AbortSignal) => Promise<Page<T>>,
) {
  const limit = Number(query.limit ?? DEFAULT_PAGE_SIZE);

  const tail =
    live && query.before === undefined && query.after === undefined && query.status === undefined;

  return async ({ client, queryKey, signal }: QueryFunctionContext): Promise<Page<T>> => {
    const count = tail ? pendingEvents(client, queryKey) : 0;

    const page =
      count > 0 && count + 1 < limit ? client.getQueryData<Page<T>>(queryKey) : undefined;

    const first = page?.items[0];

    if (!page || !first || page.scanned !== page.items.length) {
      return read(limit, signal);
    }

    const head = await read(count + 1, signal);

    if (!head.hasMore) {
      return head;
    }

    const overlap = head.items.findIndex((item) => cursor(item) === cursor(first));

    if (overlap < 0 || head.oldest !== page.oldest || head.scanned !== head.items.length) {
      return read(limit, signal);
    }

    const items = [...head.items.slice(0, overlap), ...page.items.slice(0, limit - overlap)];
    const last = items.at(-1) ?? first;
    const hasMore = page.hasMore || overlap + page.items.length > limit;

    return {
      ...head,
      items,
      hasMore,
      next: hasMore ? cursor(last) : null,
      scanned: items.length,
      scannedToAt: last.at,
    };
  };
}
