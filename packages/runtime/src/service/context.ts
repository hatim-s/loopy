import {
  type DashboardReader,
  emptyRunCounts,
  graphView,
  type RunPageQuery,
  type RunPreview,
  type StatusCounts,
  scheduleView,
} from "@loopy/contract";
import { Clock, Effect } from "effect";
import { ServiceError } from "./error";
import type { ServiceOptions } from "./registry";

const runNotFound = (id: string) =>
  new ServiceError("not_found", `No run '${id}'. Use loopy runs to list run ids.`);

export const required = <A, E>(lookup: Effect.Effect<A | undefined, E>, id?: string) =>
  Effect.flatMap(lookup, (value) =>
    value === undefined
      ? Effect.fail(id === undefined ? new ServiceError("not_found") : runNotFound(id))
      : Effect.succeed(value),
  );

// Effect's Clock is the time source the store and host read too, so one request stamps one timeline.
const now = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString());

/** Shared by every operation group so one request sees one clock and one not-found rule. */
export function makeServiceContext(options: ServiceOptions) {
  const { store } = options;
  const requireRun = (id: string) => required(options.store.getRun(id), id);
  const requireRunReference = (id: string) => required(options.store.runReference(id), id);

  const runGraph = Effect.fn("context.runGraph")(function* (id: string) {
    const run = yield* requireRunReference(id);

    return {
      revision: run.revision,
      graph: graphView(yield* (yield* options.registry()).revisionGraph(run.revision)),
    };
  });

  // Portable stores can implement the full reads. SQL adapters project the same views
  // before large fields or unrelated rows cross the adapter boundary.
  const runSummary = (id: string, payload?: RunPageQuery["payload"]) =>
    store.runSummary?.(id, payload) ??
    Effect.map(store.dashboardSnapshot(id), (snapshot) => {
      if (!snapshot) {
        return undefined;
      }

      const { run, cursor, epoch, hasUncertainExecutions } = snapshot;

      return { run, cursor, epoch, hasUncertainExecutions };
    });

  const runOutput = (id: string) =>
    store.runOutput?.(id) ??
    Effect.map(
      store.getRun(id),
      (run) => run && (run.status === "succeeded" ? { output: run.output } : {}),
    );

  const scheduleViews = Effect.fnUntraced(function* (workspace?: string) {
    if (store.scheduleViews) {
      return yield* store.scheduleViews(workspace);
    }

    const schedules = yield* store.listSchedules();
    const failures = yield* store.scheduleFailures(schedules.length);

    const key = (item: { slug: string; workspace: string }) =>
      JSON.stringify([item.workspace, item.slug]);

    const bySchedule = new Map(
      failures.map((failure) => [key(failure), { error: failure.error, retryAt: failure.retryAt }]),
    );

    return schedules
      .filter((item) => workspace === undefined || item.workspace === workspace)
      .map((item) => scheduleView(item, bySchedule.get(key(item)) ?? null));
  });

  const definitionRuns = Effect.fnUntraced(function* (
    ...[workspace, definitions, limit, payload]: Parameters<
      Required<DashboardReader>["definitionRuns"]
    >
  ) {
    if (store.definitionRuns) {
      return yield* store.definitionRuns(workspace, definitions, limit, payload);
    }

    const at = yield* now;

    const counts = new Map(
      definitions.map(({ slug, scope }) => [slug, { scope, values: emptyRunCounts() }]),
    );

    for (const row of yield* store.runCountsByDefinition()) {
      const item = counts.get(row.slug);

      if (item && (item.scope === "global" || row.workspace === workspace)) {
        item.values[row.status] += row.count;
      }
    }

    const runs = new Map<string, { counts: StatusCounts; latest: RunPreview[] }>();

    for (const [slug, { scope, values }] of counts) {
      const latest = yield* store.queryRuns({
        slug,
        workspace: scope === "global" ? undefined : workspace,
        limit,
        payload,
        now: at,
      });

      runs.set(slug, { counts: values, latest });
    }

    return runs;
  });

  return {
    ...options,
    now,
    requireRun,
    requireRunReference,
    runGraph,
    scheduleViews,
    definitionRuns,
    runOutput,
    runSummary,
  };
}

export type ServiceContext = ReturnType<typeof makeServiceContext>;
