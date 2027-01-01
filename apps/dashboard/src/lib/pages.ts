import {
  DEFAULT_PAGE_SIZE,
  type EventSummaryView,
  type GlobalLogsPage,
  type LogSummaryView,
  PAGE_LIMIT,
  type RunView,
} from "@loopy/contract";
import { type QueryKey, type UseQueryOptions, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useBackend } from "../router-context";
import { scopeKey } from "./format";
import { loaded, mapLoaded } from "./loaded";
import { type Period, periodStart } from "./period";
import {
  eventPageQuery,
  executionPageQuery,
  logPageQuery,
  runPageQuery,
  scopePageQuery,
} from "./queries";
import { pageExecution } from "./run-focus";
import type {
  EventFilters,
  ExecutionSelection,
  LogFilters,
  Pager,
  RunDetails,
  RunListFilters,
  ScanInfo,
  ScopeItemQuery,
  ScopeItemRow,
  ScopeTuple,
} from "./view-models";

/**
 * Keyset cursors for the pages behind the shown one, so the page depth is the stack length.
 * A new identity starts at the newest page.
 */
function useCursorStack<C extends string | number>(identity: string) {
  const [state, setState] = useState<{ identity: string; cursors: C[] }>({
    identity,
    cursors: [],
  });

  const current = state.identity === identity ? state : { identity, cursors: [] };

  if (state.identity !== identity) {
    setState(current);
  }

  return {
    cursor: current.cursors.at(-1),
    depth: current.cursors.length,
    hasPrevious: current.cursors.length > 0,
    push: (cursor: C) => setState((value) => ({ identity, cursors: [...value.cursors, cursor] })),
    pop: () => setState((value) => ({ ...value, cursors: value.cursors.slice(0, -1) })),
  };
}

function usePager<
  C extends string | number,
  D,
  K extends QueryKey,
  Row,
  Extra extends object,
>(spec: {
  identity: unknown;
  pageSize: number;
  query: (cursor: C | undefined, depth: number) => UseQueryOptions<D, Error, D, K>;
  nextCursor: (data: D) => C | null;
  view: (data: D) => { rows: Row[] } & Extra;
}): Pager<Row, Extra> {
  const stack = useCursorStack<C>(JSON.stringify(spec.identity));
  const page = useQuery(spec.query(stack.cursor, stack.depth));

  return {
    ...mapLoaded(loaded(page), (data) => ({
      ...spec.view(data),
      offset: stack.depth * spec.pageSize,
      hasNext: spec.nextCursor(data) !== null,
      hasPrevious: stack.hasPrevious,
    })),
    next: () => {
      const cursor = page.data === undefined ? null : spec.nextCursor(page.data);

      if (!page.isFetching && cursor !== null) {
        stack.push(cursor);
      }
    },
    previous: stack.pop,
  };
}

function useFrom(period?: Period) {
  return useMemo(() => (period ? periodStart(period, Date.now()) : undefined), [period]);
}

function scanInfo(page: Pick<GlobalLogsPage, "scannedToAt" | "oldestAt" | "newestAt">): ScanInfo {
  return {
    searchedBackTo: page.scannedToAt ?? null,
    retained:
      page.oldestAt && page.newestAt ? { oldest: page.oldestAt, newest: page.newestAt } : null,
  };
}

export function useRunPages(filters: RunListFilters, pageSize: number): Pager<RunView> {
  const backend = useBackend();
  const { period, ...query } = filters;
  const from = useFrom(period);

  return usePager({
    identity: { filters, pageSize },
    pageSize,
    query: (before: string | undefined) =>
      runPageQuery(backend, {
        ...query,
        from,
        limit: Math.min(PAGE_LIMIT, pageSize),
        before,
      }),
    nextCursor: (data) => data.next,
    view: (data) => ({ rows: data.runs }),
  });
}

export function useRunExecutions(
  snapshot: RunDetails,
  item: ScopeTuple | null,
  selected: string | null,
  selectedScope: ScopeTuple | null,
) {
  const backend = useBackend();
  const { id } = snapshot.run;
  const itemKey = item?.length ? scopeKey(item) : null;

  const itemPage = useQuery(
    executionPageQuery(backend, id, itemKey ? { scope: itemKey, limit: DEFAULT_PAGE_SIZE } : null),
  );

  const scope = selectedScope && scopeKey(selectedScope);
  const inItem = itemKey !== null && scope === itemKey;

  const current =
    scope === "[]"
      ? {
          items: snapshot.nodeRuns,
          next: snapshot.nodeRunsNext,
          truncatedOutputs: snapshot.truncatedOutputs,
        }
      : inItem
        ? itemPage.data
        : undefined;

  const known = pageExecution(current, selected);

  const lookup =
    selected && scope && known === undefined && !(inItem && itemPage.isPending)
      ? { scope, nodeId: selected, limit: 1 }
      : null;

  const deferred = useQuery(executionPageQuery(backend, id, lookup));

  const selection: ExecutionSelection | null = selectedScope && {
    scope: selectedScope,
    row:
      known === undefined
        ? mapLoaded(loaded(deferred), (page) => pageExecution(page, selected) ?? null)
        : { state: "ready", data: known, fetching: false },
  };

  return { itemPage: itemPage.data, extra: deferred.data?.items, selection };
}

export function useScopeItems(runId: string, filters: ScopeItemQuery): Pager<ScopeItemRow> {
  const backend = useBackend();

  return usePager({
    identity: { runId, filters },
    pageSize: DEFAULT_PAGE_SIZE,
    query: (after: number | undefined) =>
      scopePageQuery(backend, runId, {
        nodeId: filters.nodeId,
        parentScope: scopeKey(filters.parentScope),
        status: filters.status,
        after,
        limit: DEFAULT_PAGE_SIZE,
      }),
    nextCursor: (data) => data.next,
    view: (data) => ({ rows: data.items }),
  });
}

export function useLogPages(filters: LogFilters): Pager<LogSummaryView, ScanInfo> {
  const backend = useBackend();
  const { period, tail, ...query } = filters;
  const from = useFrom(period);

  return usePager({
    identity: filters,
    pageSize: DEFAULT_PAGE_SIZE,
    query: (before: number | undefined, depth) =>
      logPageQuery(
        backend,
        { ...query, from, before, limit: DEFAULT_PAGE_SIZE },
        tail && depth === 0,
      ),
    nextCursor: (data) => (data.hasMore ? data.next : null),
    view: (data) => ({ rows: data.items, ...scanInfo(data) }),
  });
}

export function useEventPages(filters: EventFilters): Pager<EventSummaryView, ScanInfo> {
  const backend = useBackend();
  const { period, ...query } = filters;
  const from = useFrom(period);

  return usePager({
    identity: filters,
    pageSize: DEFAULT_PAGE_SIZE,
    query: (before: number | undefined, depth) =>
      eventPageQuery(backend, { ...query, from, before, limit: DEFAULT_PAGE_SIZE }, depth === 0),
    nextCursor: (data) => (data.hasMore ? data.next : null),
    view: (data) => ({ rows: data.items, ...scanInfo(data) }),
  });
}
