import {
  type DashboardReader,
  type EventPageQuery,
  type LogPageQuery,
  type NodePageQuery,
  type OverviewQuery,
  PAGE_LIMIT,
  type RunPageQuery,
  type ScopeItemsQuery,
} from "@loopy/contract";
import type { EventListener, EventsQuery } from "@loopy/contract/server";
import {
  type ExecutionKey,
  executionKeyString,
  type NamedHookSignal,
  type RunRecord,
  type Store,
} from "@loopy/core";
import { Clock, Effect } from "effect";
import { appendAttemptLogs, applyBatch } from "./apply";
import type { SqlContext, SqlWrite } from "./context";
import type { SqlDriver } from "./driver";
import { EventListeners } from "./event-outbox";
import * as events from "./events";
import { readLog, readLogs } from "./logs";
import { readNode, readNodes } from "./nodes";
import { ownedStorageOperation, storageOperation } from "./operation";
import type { SqlStoreOptions } from "./owner-policy";
import { readEventPage, readLogPage } from "./query/feeds";
import * as nodeQueries from "./query/nodes";
import * as runQueries from "./query/runs";
import { acquireRateLimit } from "./rate-limits";
import { pauseRun, recoverPauses, requestCancel, stalePauses } from "./run-pauses";
import * as runs from "./runs";
import * as schedules from "./schedules";
import { initializeSchema } from "./schema/fresh";
import { utc } from "./timestamps";
import { readWaits, resolveWait } from "./waits";

export const DEFAULT_LEASE_MS = 60_000;

/** The caller owns the connection lifecycle and disposal. */
export class SqlRunStore implements Store, DashboardReader {
  readonly leaseMs: number;
  private readonly ctx: SqlContext;
  private readonly listeners = new EventListeners();

  constructor(db: SqlDriver, options: SqlStoreOptions) {
    initializeSchema(db);
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.ctx = { db, owner: options.owner, leaseMs: this.leaseMs };
  }

  private query<A>(operation: string, body: (ctx: SqlContext) => A) {
    return storageOperation(operation, () => body(this.ctx));
  }

  private snapshot<A>(operation: string, body: (ctx: SqlContext) => A) {
    return storageOperation(operation, () =>
      this.ctx.db.transaction(() => body(this.ctx), "deferred"),
    );
  }

  private commit<A>(now: number, body: (write: SqlWrite) => A): A {
    const write: SqlWrite = {
      ...this.ctx,
      txn: crypto.randomUUID(),
      now,
      at: utc(now),
      events: [],
      listeners: this.listeners,
    };

    const result = this.ctx.db.transaction(() => body(write), "immediate");

    this.listeners.publish(write.events);

    return result;
  }

  private write<A>(operation: string, body: (write: SqlWrite) => A) {
    return Effect.flatMap(Clock.currentTimeMillis, (now) =>
      storageOperation(operation, () => this.commit(now, body)),
    );
  }

  private ownedWrite<A>(operation: string, body: (write: SqlWrite) => A) {
    return Effect.flatMap(Clock.currentTimeMillis, (now) =>
      ownedStorageOperation(operation, () => this.commit(now, body)),
    );
  }

  subscribe(listener: EventListener, query?: EventsQuery): () => void {
    return this.listeners.subscribe(listener, query);
  }

  subscribeWake(runId: string | null, wake: () => void) {
    return this.listeners.subscribeWake(runId, wake);
  }

  close() {
    return storageOperation("close", () => this.ctx.db.close?.());
  }

  oldestEventSequence() {
    return this.query("oldestEventSequence", events.readOldestEventSequence);
  }

  events(after: number, limit: number) {
    return this.query("events", (ctx) => events.readEvents(ctx, after, limit));
  }

  transactionEvents(txn: string, after: number) {
    return this.query("transactionEvents", (ctx) => events.readTransactionEvents(ctx, txn, after));
  }

  eventBatch(query: EventsQuery) {
    return this.snapshot("eventBatch", (ctx) => events.readEventBatch(ctx, query));
  }

  epoch() {
    return this.query("epoch", (ctx) => events.readEventCursor(ctx).epoch);
  }

  eventCursor() {
    return this.query("eventCursor", events.readEventCursor);
  }

  pruneEvents(now: string) {
    return this.query("pruneEvents", (ctx) => events.pruneEvents(ctx, now));
  }

  acquireRateLimit(key: string, count: number, windowMs: number, now: string) {
    return this.write("acquireRateLimit", (write) =>
      acquireRateLimit(write, { key, count, windowMs, now }),
    );
  }

  createRun(run: RunRecord) {
    return this.write("createRun", (write) => runs.insertRun(write, run));
  }

  ownerStale(run: RunRecord, now: string) {
    return runs.isStaleRun(this.ctx, run, Date.parse(now));
  }

  getRun(id: string) {
    return this.query("getRun", (ctx) => runs.readRun(ctx, id));
  }

  claim(runId: string, token: string) {
    return this.ownedWrite("claim", (write) => runs.claimRun(write, runId, token));
  }

  wakeRun(runId: string, at: string) {
    return this.write("wakeRun", (write) => runs.wakeRun(write, runId, at));
  }

  pauseRun(runId: string) {
    return this.write("pauseRun", (write) => pauseRun(write, runId));
  }

  requestCancel(runId: string) {
    return this.write("requestCancel", (write) => requestCancel(write, runId));
  }

  recoverPauses() {
    return Effect.flatMap(Clock.currentTimeMillis, (now) =>
      storageOperation("recoverPauses", () => {
        if (stalePauses(this.ctx, now).length > 0) {
          // Recheck ownership inside the transaction before releasing a stale lease.
          this.commit(now, recoverPauses);
        }
      }),
    );
  }

  heartbeat(runId: string, token: string) {
    return this.write("heartbeat", (write) => runs.heartbeatRun(write, runId, token));
  }

  release(runId: string, token: string) {
    return this.ownedWrite("release", (write) => runs.releaseRun(write, runId, token));
  }

  dueRuns(now: string, limit: number) {
    return this.snapshot("dueRuns", (ctx) => runs.readDueRuns(ctx, now, limit));
  }

  nextWakeAt() {
    return this.query("nextWakeAt", runs.readNextWakeAt);
  }

  getNodeRun(key: ExecutionKey) {
    return this.query("getNodeRun", (ctx) => readNode(ctx, key.runId, executionKeyString(key)));
  }

  getNodeRuns(runId: string) {
    return this.query("getNodeRuns", (ctx) => readNodes(ctx, runId));
  }

  apply(batch: Parameters<Store["apply"]>[0]) {
    return this.ownedWrite("apply", (write) => applyBatch(write, batch));
  }

  appendAttemptLogs(batch: Parameters<Store["appendAttemptLogs"]>[0]) {
    return this.ownedWrite("appendAttemptLogs", (write) => appendAttemptLogs(write, batch));
  }

  getLogs(runId: string, after = 0, limit = PAGE_LIMIT) {
    return this.query("getLogs", (ctx) => readLogs(ctx, runId, after, limit));
  }

  recentLogs(id: string, after: number, limit: number) {
    return this.query("recentLogs", (ctx) => readLogs(ctx, id, after, limit, "desc"));
  }

  getWaits(runId: string) {
    return this.query("getWaits", (ctx) => readWaits(ctx, runId));
  }

  resolveWait(options: Parameters<typeof resolveWait>[1]) {
    return this.write("resolveWait", (write) => resolveWait(write, options));
  }

  resolveNamedWait(options: NamedHookSignal) {
    return this.resolveWait(options);
  }

  putSchedule(schedule: Parameters<Store["putSchedule"]>[0]) {
    return this.write("putSchedule", (write) => schedules.putSchedule(write, schedule));
  }

  setScheduleEnabled(options: Parameters<Store["setScheduleEnabled"]>[0]) {
    return this.write("setScheduleEnabled", (write) =>
      schedules.setScheduleEnabled(write, options),
    );
  }

  listSchedules() {
    return this.query("listSchedules", schedules.readSchedules);
  }

  scheduleViews(workspace?: string) {
    return this.query("scheduleViews", (ctx) => schedules.readScheduleViews(ctx, workspace));
  }

  scheduleSummaries(workspace: string) {
    return this.query("scheduleSummaries", (ctx) =>
      schedules.readScheduleSummaries(ctx, workspace),
    );
  }

  hasSchedule(workspace: string, slug: string) {
    return this.query("hasSchedule", (ctx) => schedules.hasSchedule(ctx, workspace, slug));
  }

  nextScheduleAt() {
    return this.query("nextScheduleAt", schedules.readNextScheduleAt);
  }

  deleteSchedule(workspace: string, slug: string) {
    return this.write("deleteSchedule", (write) =>
      schedules.deleteSchedule(write, { workspace, slug }),
    );
  }

  dueSchedules(now: string, limit: number) {
    return this.query("dueSchedules", (ctx) => schedules.readDueSchedules(ctx, now, limit));
  }

  fireSchedule(options: Parameters<Store["fireSchedule"]>[0]) {
    return this.write("fireSchedule", (write) => schedules.fireSchedule(write, options));
  }

  skipSchedule(options: Parameters<Store["skipSchedule"]>[0]) {
    return this.write("skipSchedule", (write) => schedules.skipSchedule(write, options));
  }

  failSchedule(options: Parameters<Store["failSchedule"]>[0]) {
    return this.write("failSchedule", (write) => schedules.failSchedule(write, options));
  }

  scheduleFailures(limit: number) {
    return this.query("scheduleFailures", (ctx) => schedules.readScheduleFailures(ctx, limit));
  }

  scheduleOverview() {
    return this.snapshot("scheduleOverview", schedules.readScheduleOverview);
  }

  dashboardSnapshot(id: string) {
    return this.snapshot("dashboardSnapshot", (ctx) => nodeQueries.readDashboardSnapshot(ctx, id));
  }

  runSummary(id: string, payload?: RunPageQuery["payload"]) {
    return this.query("runSummary", (ctx) => nodeQueries.readRunSummary(ctx, id, payload));
  }

  runOutput(id: string) {
    return this.query("runOutput", (ctx) => runQueries.readRunOutput(ctx, id));
  }

  definitionRuns(...args: Parameters<Required<DashboardReader>["definitionRuns"]>) {
    return this.snapshot("definitionRuns", (ctx) => runQueries.readDefinitionRuns(ctx, ...args));
  }

  runReference(id: string) {
    return this.query("runReference", (ctx) => runQueries.readRunReference(ctx, id));
  }

  runningCount() {
    return this.query("runningCount", runs.readRunningCount);
  }

  recentRuns(query: RunPageQuery) {
    return this.query("recentRuns", (ctx) => runQueries.recentRuns(ctx, query));
  }

  queryRuns(query: RunPageQuery) {
    return this.query("queryRuns", (ctx) => runQueries.queryRuns(ctx, query));
  }

  runCountsByDefinition() {
    return this.query("runCountsByDefinition", runQueries.readRunCountsByDefinition);
  }

  pendingHooks(ids: string[], now: string) {
    return this.query("pendingHooks", (ctx) => runQueries.readPendingHooks(ctx, ids, now));
  }

  overview(query: OverviewQuery) {
    return this.query("overview", (ctx) => runQueries.readOverview(ctx, query));
  }

  nodePage(runId: string, query: NodePageQuery) {
    return this.query("nodePage", (ctx) => nodeQueries.readNodePage(ctx, runId, query));
  }

  scopeCounts(runId: string, parentScope: string) {
    return this.query("scopeCounts", (ctx) => nodeQueries.readScopeCounts(ctx, runId, parentScope));
  }

  scopeItems(runId: string, query: ScopeItemsQuery) {
    return this.query("scopeItems", (ctx) => nodeQueries.readScopeItems(ctx, runId, query));
  }

  execution(runId: string, key: string, after = 0) {
    return this.query("execution", (ctx) => nodeQueries.readExecution(ctx, runId, key, after));
  }

  logPage(query: LogPageQuery) {
    return this.snapshot("logPage", (ctx) => readLogPage(ctx, query));
  }

  logDetail(id: number) {
    return this.query("logDetail", (ctx) => readLog(ctx, id));
  }

  eventPage(query: EventPageQuery) {
    return this.snapshot("eventPage", (ctx) => readEventPage(ctx, query));
  }

  eventDetail(sequence: number) {
    return this.query("eventDetail", (ctx) => events.readEvent(ctx, sequence));
  }
}
