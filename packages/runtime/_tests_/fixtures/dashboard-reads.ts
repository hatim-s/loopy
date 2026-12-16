import { Effect } from "effect";
import type { largeMapFixture, manyRunsFixture } from "./dashboard-scale";

type LargeMap = Awaited<ReturnType<typeof largeMapFixture>>;

type ManyRuns = Awaited<ReturnType<typeof manyRunsFixture>>;

/** The dashboard's bounded reads over both synthetic scale datasets. */
export function dashboardReads(map: LargeMap, runs: ManyRuns) {
  return {
    mapSnapshot: () => Effect.runPromise(map.service.runSnapshot(map.runId)),
    mapItemPage: () =>
      Effect.runPromise(
        map.store.scopeItems(map.runId, { nodeId: map.mapNodeId, parentScope: "[]", limit: 50 }),
      ),
    mapSelectedItem: () =>
      Effect.runPromise(
        map.store.nodePage(map.runId, {
          scope: JSON.stringify([{ nodeId: map.mapNodeId, index: 9999 }]),
          limit: 50,
        }),
      ),
    mapLogPage: () => Effect.runPromise(map.store.logPage({ runId: map.runId, limit: 100 })),
    mapEventPage: () => Effect.runPromise(map.store.eventPage({ runId: map.runId, limit: 100 })),
    runPage: () => Effect.runPromise(runs.service.listRuns({ limit: 50 })),
    workspaceRunPage: () =>
      Effect.runPromise(
        runs.store.queryRuns({ workspace: runs.root, limit: 50, now: new Date().toISOString() }),
      ),
    overview: () =>
      Effect.runPromise(
        runs.service.overview({
          from: "2026-10-15T00:00:00.000Z",
          to: "2026-10-22T00:00:00.000Z",
          bucketSeconds: 3600,
        }),
      ),
    loopySummaries: () => Effect.runPromise(runs.service.listLoopies(runs.root)),
  };
}
