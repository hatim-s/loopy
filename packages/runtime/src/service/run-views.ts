import {
  emptyRunCounts,
  encodeRunCursor,
  loopyView,
  type RunPageQuery,
  type RunPreview,
  type RunView,
  type routes,
  runView,
  serverEvent,
} from "@loopy/contract";
import type { EventsQuery } from "@loopy/contract/server";
import { isTerminalRun, type RunRecord, type RuntimeEvent } from "@loopy/core";
import { Effect, type Schema, Struct } from "effect";
import { required, type ServiceContext } from "./context";

export function makeRunViews(context: ServiceContext) {
  const view = Effect.fn("run-views.view")(function* (run: RunRecord) {
    return (yield* resolve([run]))(run);
  });

  const resolve = Effect.fn("run-views.resolve")(function* (
    runs: RunRecord[],
    payload?: RunPageQuery["payload"],
  ) {
    const now = yield* context.now;
    const ids = runs.flatMap((run) => (isTerminalRun(run.status) ? [] : [run.id]));
    const hooks = ids.length ? yield* context.store.pendingHooks(ids, now) : undefined;

    return (run: RunRecord): RunView =>
      runView({
        run,
        payload,
        hook: hooks?.get(run.id),
        ownerStale: context.store.ownerStale(run, now),
      });
  });

  const recentRuns = Effect.fn("run-views.recentRuns")(function* (
    query: Schema.Schema.Type<typeof routes.recentRuns.query>,
  ) {
    const { store } = context;
    const page = { ...query, now: yield* context.now };

    if (store.recentRuns) {
      return yield* store.recentRuns(page);
    }

    const runs = yield* store.queryRuns({ ...page, payload: "omit" });

    return runs.map((run) => Struct.pick(run, ["id", "slug", "workspace", "status", "updatedAt"]));
  });

  const listRuns = Effect.fn("run-views.listRuns")(function* (
    query: Schema.Schema.Type<typeof routes.runs.query>,
  ) {
    // One extra row tells whether an older page exists, so a full last page offers no empty next.
    const rows = yield* context.store.queryRuns({
      ...query,
      limit: query.limit + 1,
      now: yield* context.now,
    });

    const runs = rows.slice(0, query.limit);
    const last = runs.at(-1);
    const resolved = yield* resolve(runs, query.payload);

    return {
      runs: runs.map(resolved),
      next: rows.length > query.limit && last ? encodeRunCursor(last) : null,
    };
  });

  const listLoopies = Effect.fn("run-views.listLoopies")(function* (
    callerWorkspace: string,
    payload?: "omit",
  ) {
    const workspace = yield* context.canonicalWorkspace(callerWorkspace);
    const registry = yield* context.registry();

    const definitions = yield* registry.listSummaries();

    if (definitions.length === 0) {
      return [];
    }

    const [schedules, runs] = yield* Effect.all([
      context.store.scheduleSummaries?.(workspace) ?? context.scheduleViews(workspace),
      context.definitionRuns(workspace, definitions, 10, payload),
    ]);

    const resolveRun = yield* resolve(
      [...runs.values()].flatMap((row) => row.latest),
      payload,
    );

    const workspaceSchedules = new Map(schedules.map((schedule) => [schedule.slug, schedule]));

    return definitions.map((saved) => {
      const savedRuns = runs.get(saved.slug);

      return loopyView({ ...saved, workspace }, workspaceSchedules.get(saved.slug) ?? null, {
        counts: savedRuns?.counts ?? emptyRunCounts(),
        latest: savedRuns?.latest.map(resolveRun) ?? [],
      });
    });
  });

  const snapshot = Effect.fn("run-views.snapshot")(function* <S extends { run: RunPreview }, E>(
    id: string,
    read: Effect.Effect<S | undefined, E>,
    payload?: RunPageQuery["payload"],
  ) {
    const { run, ...rest } = yield* required(read, id);

    return { ...rest, run: (yield* resolve([run], payload))(run) };
  });

  const events = Effect.fn("run-views.events")(function* (
    transaction: RuntimeEvent[],
    watch?: EventsQuery["watch"],
  ) {
    const runs = transaction.flatMap((event) => (event.entity === "run" ? [event.record] : []));
    const view = yield* resolve(runs, watch === "status" || watch === "logs" ? "omit" : undefined);

    return transaction.map((event) => serverEvent(event, view, watch === "dashboard"));
  });

  return {
    view,
    resolve,
    queries: {
      recentRuns,
      listRuns,
      listLoopies,
      runSnapshot: (id: string) => snapshot(id, context.store.dashboardSnapshot(id)),
      runSummary: (id: string, payload?: RunPageQuery["payload"]) =>
        snapshot(id, context.runSummary(id, payload), payload),
      events,
      cursor: () => context.store.eventCursor(),
    },
  };
}

export type RunViews = ReturnType<typeof makeRunViews>;
