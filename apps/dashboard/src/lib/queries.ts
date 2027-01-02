import {
  executionKeyString,
  type RouteName,
  type RunsQuery,
  type ServerEvent,
} from "@loopy/contract";
import {
  keepPreviousData,
  type QueryKey,
  queryOptions,
  skipToken,
  type UseQueryOptions,
} from "@tanstack/react-query";
import type { ApiInput, ApiQuery, ApiResult, LoopyBackend } from "../backend/backend";
import { scopeKey } from "./format";
import { keys } from "./keys";
import { feedReader } from "./stream/feed";

export const QUERY_GC_TIME = 60_000;

export const pinned = { staleTime: Infinity, gcTime: QUERY_GC_TIME };

const paged = { gcTime: 0, placeholderData: keepPreviousData };

// feedReader keeps unchanged rows by cursor. Comparing by array index would copy every shifted row.
const feed = { ...paged, structuralSharing: false };

export type ReadOptions<R extends RouteName> = Omit<
  UseQueryOptions<ApiResult<R>>,
  "queryFn" | "queryKey" | "initialData"
> & { queryKey?: QueryKey };

// Use the wire input as the cache key unless stream updates or mutations address the query directly.
export function read<R extends RouteName>(
  backend: LoopyBackend,
  name: R,
  input: ApiInput<R> | null,
  options: ReadOptions<R> = {},
) {
  return queryOptions({
    ...options,
    queryKey: options.queryKey ?? keys.read(name, input),
    queryFn: input === null ? skipToken : ({ signal }) => backend.call(name, input, signal),
  });
}

export function loopiesQuery(backend: LoopyBackend, workspace?: string | null) {
  const queryKey = workspace === undefined ? keys.loopies : keys.workspaceLoopies(workspace);
  const input = workspace === null ? null : { query: { workspace, payload: "omit" as const } };

  return read(backend, "loopies", input, { queryKey });
}

export function runPageQuery(backend: LoopyBackend, query: RunsQuery & { limit: number }) {
  // Only succeeded rows show an output preview in the results column.
  const payload =
    query.status === undefined || query.status === "succeeded" ? "omit-input" : "omit";

  return read(
    backend,
    "runs",
    { query: { ...query, payload } },
    { ...paged, queryKey: keys.runPage(query) },
  );
}

// The stream patches the snapshot. A run's graph and source are fixed by its revision.
export function runQuery(backend: LoopyBackend, id: string) {
  return read(backend, "run", { params: { id } }, { ...pinned, queryKey: keys.run(id) });
}

export function executionPageQuery(
  backend: LoopyBackend,
  id: string,
  query: ApiQuery<"executions"> | null,
) {
  return read(backend, "executions", query && { params: { id }, query }, {
    gcTime: 0,
    meta: {
      refresh: (event) =>
        query !== null &&
        event.entity === "node" &&
        event.runId === id &&
        (query.nodeId === undefined || event.record.key.nodeId === query.nodeId) &&
        scopeKey(event.record.key.scope) === (query.scope ?? "[]"),
    },
  });
}

export function executionQuery(backend: LoopyBackend, id: string, key: string | undefined) {
  const input = key === undefined ? null : { params: { id }, query: { key } };

  return read(backend, "execution", input, {
    gcTime: QUERY_GC_TIME,
    meta: {
      refresh: (event) =>
        key !== undefined &&
        event.entity === "node" &&
        event.runId === id &&
        executionKeyString(event.record.key) === key,
    },
  });
}

// A scoped execution contributes to the counts of every enclosing map.
function inScope(id: string, parentScope = "[]", nodeId?: string) {
  return (event: ServerEvent) =>
    event.entity === "node" &&
    event.runId === id &&
    event.record.key.scope.some(
      (part, depth, scope) =>
        (nodeId === undefined || part.nodeId === nodeId) &&
        scopeKey(scope.slice(0, depth)) === parentScope,
    );
}

export function scopePageQuery(backend: LoopyBackend, id: string, query: ApiQuery<"scopeItems">) {
  return read(
    backend,
    "scopeItems",
    { params: { id }, query },
    {
      ...paged,
      meta: { refresh: inScope(id, query.parentScope, query.nodeId) },
    },
  );
}

export function scopesQuery(backend: LoopyBackend, id: string, parentScope: string | null) {
  const input = parentScope === null ? null : { params: { id }, query: { parentScope } };

  return read(backend, "scopes", input, {
    queryKey: keys.scopes(id, parentScope),
    gcTime: 0,
    meta: parentScope === null ? undefined : { refresh: inScope(id, parentScope) },
  });
}

// A status filter joins historical rows to the run's current status.
function statusChanged(query: ApiQuery<"globalLogs">, event: ServerEvent) {
  return (
    query.status !== undefined &&
    event.entity === "run" &&
    event.kind !== "heartbeat" &&
    (query.slug === undefined || query.slug === event.record.slug) &&
    (query.workspace === undefined || query.workspace === event.record.workspace)
  );
}

export function logPageQuery(backend: LoopyBackend, query: ApiQuery<"globalLogs">, live: boolean) {
  return queryOptions({
    ...feed,
    queryKey: keys.read("globalLogs", { query }),
    queryFn: feedReader(query, live, (limit, signal) =>
      backend.call("globalLogs", { query: { ...query, limit } }, signal),
    ),
    meta: {
      refresh: (event) =>
        live &&
        (query.runId === undefined || query.runId === event.runId) &&
        (statusChanged(query, event) ||
          (event.entity === "log" &&
            (query.level === undefined || query.level === event.record.level) &&
            (query.executionKey === undefined ||
              query.executionKey === event.record.position.executionKey))),
    },
  });
}

export function eventPageQuery(
  backend: LoopyBackend,
  query: ApiQuery<"eventHistory">,
  live: boolean,
) {
  return queryOptions({
    ...feed,
    queryKey: keys.read("eventHistory", { query }),
    queryFn: feedReader(query, live, (limit, signal) =>
      backend.call("eventHistory", { query: { ...query, limit } }, signal),
    ),
    // Any transaction can prune older rows, even when it falls outside the current filters.
    meta: { refresh: () => live },
  });
}
