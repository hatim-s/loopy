import type {
  ExecutionDetail,
  RouteName,
  RunSnapshotView,
  RunView,
  ScopeCountsView,
} from "@loopy/contract";
import { useQuery } from "@tanstack/react-query";
import { Struct } from "effect";
import type { ApiInput, ApiResult } from "../backend/backend";
import { useBackend } from "../router-context";
import { useClock } from "./clock";
import { scopeKey } from "./format";
import { keys } from "./keys";
import { loaded, mapLoaded } from "./loaded";
import { PERIOD, type Period, periodStart } from "./period";
import {
  executionQuery,
  loopiesQuery,
  pinned,
  QUERY_GC_TIME,
  type ReadOptions,
  read,
  runQuery,
  scopesQuery,
} from "./queries";
import type { ExecutionView, Lazy, RunDetails, ScopeTuple } from "./view-models";

function useRead<R extends RouteName>(
  name: R,
  input: ApiInput<R> | null,
  options?: ReadOptions<R>,
) {
  return loaded(useQuery(read(useBackend(), name, input, options)));
}

// The overview window moves a minute at a time so its query key stays put between ticks.
const OVERVIEW_TICK_MS = 60_000;

export function useOverview(period: Period) {
  const now = useClock(OVERVIEW_TICK_MS);
  const from = periodStart(period, now);
  const to = new Date(now).toISOString();
  const query = { from, to, bucketSeconds: PERIOD[period].bucketSeconds };

  return useRead(
    "overview",
    { query },
    {
      gcTime: QUERY_GC_TIME,
      meta: {
        refresh: (event) =>
          event.entity === "run" &&
          event.kind !== "heartbeat" &&
          event.record.createdAt >= from &&
          event.record.createdAt < to,
      },
    },
  );
}

export function useCatalog<T = ApiResult<"catalog">>(select?: (rows: ApiResult<"catalog">) => T) {
  const catalog = read(useBackend(), "catalog", {}, { queryKey: keys.catalog });

  return loaded(useQuery({ ...catalog, select }));
}

export function useLoopyRows(workspace?: string | null) {
  return loaded(useQuery(loopiesQuery(useBackend(), workspace)));
}

// The cursor advances on every log line, even when nothing on the run page changed.
function runDetails(snapshot: RunSnapshotView): RunDetails {
  return Struct.omit(snapshot, ["epoch", "cursor"]);
}

export function useRunSnapshot(id: string) {
  return loaded(useQuery({ ...runQuery(useBackend(), id), select: runDetails }));
}

export function useRunGraph(id: string) {
  return useRead("runGraph", { params: { id } }, pinned);
}

export function useLoopyGraph(slug: string, workspace: string) {
  return useRead("graph", { params: { slug }, query: { workspace } });
}

export function useDefinition(slug: string, workspace: string) {
  return useRead("definition", { params: { slug }, query: { workspace } });
}

export function useRunPayload(run: RunView | null): Lazy<ApiResult<"runPayload">> {
  const id = run?.id;

  const query = useRead("runPayload", run?.truncatedFields ? { params: { id: run.id } } : null, {
    gcTime: 0,
    meta: {
      refresh: (event) =>
        event.entity === "run" && event.runId === id && event.record.status === "succeeded",
    },
  });

  if (run === null) {
    return { state: "idle" };
  }

  return run.truncatedFields ? query : { state: "ready", data: run, fetching: false };
}

export function useRunSource(id: string, enabled: boolean) {
  return useRead("runSource", { params: { id } }, { ...pinned, enabled });
}

// Latest definition reads can change after a save. Load source with the graph, even when hidden.
export function useLoopySource(slug: string, workspace: string) {
  return useRead("source", { params: { slug }, query: { workspace } }, { gcTime: QUERY_GC_TIME });
}

const NO_SCOPES: ScopeCountsView[] = [];

export function useScopes(runId: string, parentScope: ScopeTuple | null) {
  const query = useQuery(scopesQuery(useBackend(), runId, parentScope && scopeKey(parentScope)));

  return query.data ?? NO_SCOPES;
}

function attemptsIncomplete(detail: ExecutionDetail): boolean {
  return detail.attemptsNext !== null || detail.attempts.length < detail.node.attempt;
}

export function useExecution(runId: string, key: string | null): Lazy<ExecutionView> {
  const query = useQuery(executionQuery(useBackend(), runId, key ?? undefined));

  if (key === null) {
    return { state: "idle" };
  }

  return mapLoaded(loaded(query), (data) => ({
    ...data,
    attemptsIncomplete: attemptsIncomplete(data),
  }));
}

export function useLog(id: number) {
  return mapLoaded(useRead("log", { params: { id } }, pinned), (data) => data.log);
}

export function useEvent(sequence: number) {
  return useRead("event", { params: { sequence } }, pinned);
}

// The daemon's counters do not travel on the event stream.
export function useDaemon() {
  return useRead("daemon", {}, { refetchInterval: 5000, retry: false });
}

export function useScheduleOverview() {
  return useRead("scheduleOverview", {}, { queryKey: keys.scheduleOverview });
}

export function useSchedules(workspace: string | null) {
  return useRead("schedules", workspace === null ? null : { query: { workspace } }, {
    queryKey: keys.schedules(workspace),
  });
}
