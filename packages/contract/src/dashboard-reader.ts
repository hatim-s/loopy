import {
  type HookRecord,
  type Json,
  type LogRecord,
  RUN_STATUSES,
  type RunRecord,
  type RunStatus,
  type RuntimeEvent,
  type Schedule,
  type StorageError,
} from "@loopy/core";
import type { Effect, Schema } from "effect";
import type { routes, runsQuerySchema } from "./api";
import type {
  EventHistoryPage,
  ExecutionDetail,
  ExecutionPage,
  eventHistoryQuerySchema,
  executionQuerySchema,
  GlobalLogsPage,
  globalLogsQuerySchema,
  logDetailSchema,
  OverviewView,
  overviewQuerySchema,
  ScheduleOverviewView,
  ScopeCountsView,
  ScopeItemsPage,
  scopeItemsQuerySchema,
  statusCountsSchema,
} from "./dashboard";
import type { DefinitionSummary } from "./definition-summary";
import type { RunSnapshotView, RunView, ScheduleView } from "./views";

export function emptyRunCounts(): Record<RunStatus, number> {
  // SAFETY: RUN_STATUSES enumerates every RunStatus literal.
  return Object.fromEntries(RUN_STATUSES.map((status) => [status, 0])) as Record<RunStatus, number>;
}

export type PendingHook = HookRecord & { expiresAt: string | null };

// A page row whose oversized input or output the store replaced with null, with the real sizes.
export type RunPreview = RunRecord & Pick<RunView, "truncatedFields">;

export type StatusCounts = Schema.Schema.Type<typeof statusCountsSchema>;

export type RecentRun = Schema.Schema.Type<typeof routes.recentRuns.response>[number];

export type RunPageQuery = Schema.Schema.Type<typeof runsQuerySchema> & { now: string };

export type OverviewQuery = Schema.Schema.Type<typeof overviewQuerySchema>;

export type NodePageQuery = Schema.Schema.Type<typeof executionQuerySchema>;

export type ScopeItemsQuery = Schema.Schema.Type<typeof scopeItemsQuerySchema>;

export type LogPageQuery = Schema.Schema.Type<typeof globalLogsQuerySchema>;

export type EventPageQuery = Schema.Schema.Type<typeof eventHistoryQuerySchema>;

export type RunDefinitionCount = {
  workspace: string;
  slug: string;
  status: RunStatus;
  count: number;
};

type DashboardSnapshot = Omit<RunSnapshotView, "run"> & { run: RunPreview };

type RunSummary = Pick<DashboardSnapshot, "run" | "hasUncertainExecutions" | "cursor" | "epoch">;

export type ScheduleSummary = Pick<Schedule, "slug" | "cron" | "tz" | "enabled" | "nextFireAt">;

export interface DashboardReader {
  /** Optional projections save reads when the store can compute them directly. */
  scheduleViews?(workspace?: string): Effect.Effect<ScheduleView[], StorageError>;
  scheduleSummaries?(workspace: string): Effect.Effect<ScheduleSummary[], StorageError>;
  hasSchedule?(workspace: string, slug: string): Effect.Effect<boolean, StorageError>;
  scheduleOverview(): Effect.Effect<ScheduleOverviewView, StorageError>;
  dashboardSnapshot(id: string): Effect.Effect<DashboardSnapshot | undefined, StorageError>;
  runSummary?(
    id: string,
    payload?: RunPageQuery["payload"],
  ): Effect.Effect<RunSummary | undefined, StorageError>;
  runOutput?(id: string): Effect.Effect<{ output?: Json } | undefined, StorageError>;
  definitionRuns?(
    workspace: string,
    definitions: readonly Pick<DefinitionSummary, "slug" | "scope">[],
    limit: number,
    payload?: "omit",
  ): Effect.Effect<Map<string, { counts: StatusCounts; latest: RunPreview[] }>, StorageError>;
  runReference(
    id: string,
  ): Effect.Effect<
    Pick<RunRecord, "id" | "slug" | "workspace" | "revision"> | undefined,
    StorageError
  >;
  runningCount(): Effect.Effect<number, StorageError>;
  recentRuns?(query: RunPageQuery): Effect.Effect<RecentRun[], StorageError>;
  queryRuns(query: RunPageQuery): Effect.Effect<RunPreview[], StorageError>;
  runCountsByDefinition(): Effect.Effect<RunDefinitionCount[], StorageError>;
  pendingHooks(ids: string[], now: string): Effect.Effect<Map<string, PendingHook>, StorageError>;
  overview(query: OverviewQuery): Effect.Effect<OverviewView, StorageError>;
  nodePage(runId: string, query: NodePageQuery): Effect.Effect<ExecutionPage, StorageError>;
  scopeCounts(runId: string, parentScope: string): Effect.Effect<ScopeCountsView[], StorageError>;
  scopeItems(runId: string, query: ScopeItemsQuery): Effect.Effect<ScopeItemsPage, StorageError>;
  execution(
    runId: string,
    key: string,
    after?: number,
  ): Effect.Effect<ExecutionDetail | undefined, StorageError>;
  recentLogs?(id: string, after: number, limit: number): Effect.Effect<LogRecord[], StorageError>;
  logPage(query: LogPageQuery): Effect.Effect<GlobalLogsPage, StorageError>;
  logDetail(
    id: number,
  ): Effect.Effect<Schema.Schema.Type<typeof logDetailSchema> | undefined, StorageError>;
  eventPage(query: EventPageQuery): Effect.Effect<EventHistoryPage, StorageError>;
  eventDetail(sequence: number): Effect.Effect<RuntimeEvent | undefined, StorageError>;
}
