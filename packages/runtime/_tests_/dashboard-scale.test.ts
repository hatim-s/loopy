import { expect, test } from "bun:test";
import {
  decodeBoundary,
  executionKeyString,
  MAX_PREVIEW_BYTES,
  PAGE_LIMIT,
  routes,
} from "@loopy/contract";
import { Effect } from "effect";
import { dashboardReads } from "./fixtures/dashboard-reads";
import { largeMapFixture, manyRunsFixture } from "./fixtures/dashboard-scale";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { fixtureScope } from "./fixtures/test-scope";

function bytes<T>(value: T) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

test("dashboard queries bound payloads independently across 10k map rows and 10k workflow runs", async () => {
  const scope = fixtureScope();
  const map = await largeMapFixture(qualityTestRoot("dashboard-10k-map"), scope);
  const runs = await manyRunsFixture(qualityTestRoot("dashboard-10k-runs"), scope);
  const reads = dashboardReads(map, runs);

  const snapshot = decodeBoundary(routes.run.response)(await reads.mapSnapshot());
  expect(snapshot.nodeRuns.length).toBeLessThanOrEqual(PAGE_LIMIT);
  expect((await Effect.runPromise(map.store.scopeCounts(map.runId, "[]")))[0]?.total).toBe(10000);
  expect(bytes(snapshot)).toBeLessThan(25000);
  expect(snapshot.run.truncatedFields?.input).toBeGreaterThan(MAX_PREVIEW_BYTES);

  const items = await reads.mapItemPage();
  expect(items.items).toHaveLength(50);
  expect(items.next).toBe(49);

  const filteredItems = await Effect.runPromise(
    map.store.scopeItems(map.runId, {
      nodeId: map.mapNodeId,
      parentScope: "[]",
      status: "succeeded",
      after: 49,
      limit: 50,
    }),
  );

  expect(filteredItems.items).toHaveLength(50);
  expect(filteredItems.items[0]?.index).toBe(50);
  expect(filteredItems.next).toBe(99);
  expect(
    await Effect.runPromise(
      map.store.scopeItems(map.runId, {
        nodeId: map.mapNodeId,
        parentScope: "[]",
        status: "failed",
        limit: 50,
      }),
    ),
  ).toEqual({ items: [], next: null });

  const selected = await reads.mapSelectedItem();
  expect(selected.items).toHaveLength(1);
  expect(selected.items[0]).not.toHaveProperty("inputView");
  const key = selected.items[0] ? executionKeyString(selected.items[0].key) : "";
  const detail = await Effect.runPromise(map.service.execution(map.runId, { key }));
  expect(detail.node.inputView?.state).toBe("available");
  expect((await Effect.runPromise(map.service.runSource(map.runId))).status).toBe("available");
  expect((await Effect.runPromise(map.service.runGraph(map.runId))).graph.name).toBe(
    "reindex-docs",
  );

  const logs = await reads.mapLogPage();
  expect(logs.items).toHaveLength(100);
  expect(logs.scanned).toBe(100);
  expect(logs.items[0]).not.toHaveProperty("data");

  const events = await reads.mapEventPage();
  expect(events.items).toHaveLength(100);
  expect(events.items[0]).not.toHaveProperty("record");

  const page = await reads.runPage();
  expect(page.runs).toHaveLength(50);
  expect(page.next).not.toBeNull();

  const next = await Effect.runPromise(
    runs.service.listRuns({ limit: 50, before: page.next ?? undefined }),
  );

  expect(next.runs).toHaveLength(50);
  expect(new Set([...page.runs, ...next.runs].map((run) => run.id)).size).toBe(100);

  const workspacePage = await reads.workspaceRunPage();
  expect(workspacePage).toHaveLength(50);
  expect(workspacePage.every((run) => run.workspace === runs.root)).toBe(true);

  const summary = await reads.overview();
  expect(summary.counts.succeeded).toBe(9000);
  expect(summary.counts.failed).toBe(1000);
  expect(summary.buckets).toHaveLength(168);

  const loopies = await reads.loopySummaries();
  expect(loopies[0]?.latestRuns).toHaveLength(10);
  expect(loopies[0]?.counts.succeeded).toBe(9000);
}, 60000);
