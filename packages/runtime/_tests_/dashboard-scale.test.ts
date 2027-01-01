import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import {
  decodeBoundary,
  executionKeyString,
  MAX_PREVIEW_BYTES,
  PAGE_LIMIT,
  routes,
} from "@loopy/contract";
import { Effect } from "effect";
import { largeMapFixture, manyRunsFixture } from "./fixtures/dashboard-scale";
import { qualityTestRoot } from "./fixtures/quality-test-root";

const run = Effect.runPromise;

test("dashboard queries bound payloads independently across 10k map rows and 10k workflow runs", async () => {
  const { store, service, runId, mapNodeId } = await largeMapFixture(
    qualityTestRoot("dashboard-10k-map"),
  );

  const snapshot = decodeBoundary(routes.run.response)(await run(service.runSnapshot(runId)));
  expect(snapshot.nodeRuns.length).toBeLessThanOrEqual(PAGE_LIMIT);
  expect((await run(store.scopeCounts(runId, "[]")))[0]?.total).toBe(10000);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(25000);
  expect(snapshot.run.truncatedFields?.input).toBeGreaterThan(MAX_PREVIEW_BYTES);

  const query = { nodeId: mapNodeId, parentScope: "[]", limit: 50 };
  const items = await run(store.scopeItems(runId, query));
  expect(items.items).toHaveLength(50);
  expect(items.next).toBe(49);

  const filteredItems = await run(
    store.scopeItems(runId, { ...query, status: "succeeded", after: 49 }),
  );

  expect(filteredItems.items).toHaveLength(50);
  expect(filteredItems.items[0]?.index).toBe(50);
  expect(filteredItems.next).toBe(99);
  expect(await run(store.scopeItems(runId, { ...query, status: "failed" }))).toEqual({
    items: [],
    next: null,
  });

  const scope = JSON.stringify([{ nodeId: mapNodeId, index: 9999 }]);
  const selected = await run(store.nodePage(runId, { scope, limit: 50 }));
  expect(selected.items).toHaveLength(1);
  const [node] = selected.items;
  assert.ok(node);
  expect(node).not.toHaveProperty("inputView");
  const detail = await run(service.execution(runId, { key: executionKeyString(node.key) }));
  expect(detail.node.inputView?.state).toBe("available");
  expect((await run(service.runSource(runId))).status).toBe("available");
  expect((await run(service.runGraph(runId))).graph.name).toBe("reindex-docs");

  const logs = await run(store.logPage({ runId, limit: 100 }));
  expect(logs.items).toHaveLength(100);
  expect(logs.scanned).toBe(100);
  expect(logs.items[0]).not.toHaveProperty("data");

  const events = await run(store.eventPage({ runId, limit: 100 }));
  expect(events.items).toHaveLength(100);
  expect(events.items[0]).not.toHaveProperty("record");

  const runs = await manyRunsFixture(qualityTestRoot("dashboard-10k-runs"));
  const page = await run(runs.service.listRuns({ limit: 50 }));
  expect(page.runs).toHaveLength(50);
  assert.ok(page.next);
  const next = await run(runs.service.listRuns({ limit: 50, before: page.next }));

  expect(next.runs).toHaveLength(50);
  expect(new Set([...page.runs, ...next.runs].map((run) => run.id)).size).toBe(100);

  const to = "2026-10-22T00:00:00.000Z";

  const workspacePage = await run(
    runs.store.queryRuns({ workspace: runs.root, limit: 50, now: to }),
  );

  expect(workspacePage).toHaveLength(50);
  expect(workspacePage.every((run) => run.workspace === runs.root)).toBe(true);

  const summary = await run(
    runs.service.overview({ from: "2026-10-15T00:00:00.000Z", to, bucketSeconds: 3600 }),
  );

  expect(summary.counts.succeeded).toBe(9000);
  expect(summary.counts.failed).toBe(1000);
  expect(summary.buckets).toHaveLength(168);

  const loopies = await run(runs.service.listLoopies(runs.root));
  expect(loopies[0]?.latestRuns).toHaveLength(10);
  expect(loopies[0]?.counts.succeeded).toBe(9000);
}, 60000);
