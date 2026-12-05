import { expect, test } from "bun:test";
import { decodeBoundary, nodeIdSchema, routes } from "@loopy/contract";
import { makeLocalService } from "@loopy/runtime/local";
import { Effect } from "effect";
import { fixture, save } from "../../../packages/compiler/_tests_/fixtures/project";
import { newRun } from "../../../packages/core/_tests_/fixtures/run";
import { runFixture } from "../../../packages/runtime/_tests_/fixtures/project";
import { daemonToken, startTestDaemon } from "../../../packages/runtime/_tests_/fixtures/server";
import { fixtureStore } from "../../../packages/runtime/_tests_/fixtures/service-runtime";
import { localHttpBackend } from "../src/backend/local-http";
import { applyToSnapshot } from "../src/lib/stream/snapshot";

test("the cache retains the server's streamed output preview size", async () => {
  const f = fixture("stream-preview", "run: () => null");
  const store = await fixtureStore(f.home);

  const service = makeLocalService({
    store,
    home: f.home,
  });

  try {
    await Effect.runPromise(store.createRun(newRun()));
    await Effect.runPromise(store.claim("run", "owner"));
    await Effect.runPromise(
      store.apply({
        runId: "run",
        token: "owner",
        effects: [
          {
            kind: "write_node_run",
            nodeRun: {
              key: { runId: "run", nodeId: decodeBoundary(nodeIdSchema)("code"), scope: [] },
              attempt: 1,
              maxAttempts: 1,
              startedAt: newRun().createdAt,
              endedAt: newRun().createdAt,
              status: "succeeded",
              receipt: "finished",
              output: "x".repeat(20000),
            },
          },
        ],
      }),
    );

    const event = (
      await Effect.runPromise(service.events(await Effect.runPromise(store.events(0, 20))))
    ).find((value) => value.entity === "node");

    if (!event || event.record.status !== "succeeded") {
      throw new Error("Expected a successful node event.");
    }

    const wire = decodeBoundary(routes.events.response)(event);
    expect(event.record.output).toBeNull();
    expect(event.truncatedOutputBytes).toBe(20002);

    const initial = decodeBoundary(routes.run.response)(
      await Effect.runPromise(service.runSnapshot("run")),
    );

    const cached = applyToSnapshot(
      { ...initial, cursor: 0, nodeRuns: [], truncatedOutputs: {} },
      wire,
    );

    expect(Object.values(cached.truncatedOutputs ?? {})).toEqual([20002]);
    expect(cached.nodeRuns[0]).toMatchObject({ status: "succeeded", output: null });
  } finally {
    await Effect.runPromise(store.close());
  }
});

test("HTTP dashboard reads pin source and page diagnostic payloads outside the slim snapshot", async () => {
  const f = fixture(
    "dashboard-http",
    `run: () => {
    log("inspection", { count: 4 });
    log("second inspection");
    return wait("approve", { payload: { kind: "value", type: "boolean" } });
  }`,
  );

  await save(f);
  const run = await runFixture(f);
  const { url } = await startTestDaemon({ home: f.home, cwd: f.cwd, concurrency: 1 });
  const token = daemonToken(url);
  const backend = localHttpBackend({ baseUrl: url.origin, token });

  const snapshot = await backend.call("run", { params: { id: run.id } });
  const firstLogs = await backend.call("logs", { params: { id: run.id }, query: { limit: 1 } });
  expect(firstLogs).toHaveLength(1);

  const nextLogs = await backend.call("logs", {
    params: { id: run.id },
    query: { limit: 1, after: firstLogs[0]!.seq },
  });

  expect(nextLogs).toHaveLength(1);
  expect(nextLogs[0]?.seq).toBeGreaterThan(firstLogs[0]!.seq);
  expect(snapshot.run.waitingOn?.hook).toBe("approve");

  const source = await backend.call("runSource", { params: { id: run.id } });
  expect(source.status).toBe("available");

  if (source.status === "available") {
    expect(source.files[0]?.content).toContain('wait("approve"');
    expect(source.ranges.length).toBeGreaterThan(0);
  }

  const logs = await backend.call("globalLogs", { query: { runId: run.id, limit: 1 } });
  expect(logs.items).toHaveLength(1);
  expect(logs.items[0]?.message).toBe("second inspection");
  expect(logs.items[0]).not.toHaveProperty("data");

  const detail = await backend.call("log", { params: { id: logs.items[0]!.id } });
  expect(detail.log.message).toBe("second inspection");

  const events = await backend.call("eventHistory", { query: { runId: run.id, limit: 2 } });
  expect(events.items).toHaveLength(2);
  expect(events.items[0]).not.toHaveProperty("record");

  const event = await backend.call("event", { params: { sequence: events.items[0]!.sequence } });
  expect(event.runId).toBe(run.id);

  const nodes = await backend.call("executions", { params: { id: run.id }, query: { limit: 1 } });
  expect(nodes.items).toHaveLength(1);
  expect(nodes.next).not.toBeNull();

  const from = new Date(Date.now() - 60000).toISOString();
  const to = new Date(Date.now() + 60000).toISOString();
  const overview = await backend.call("overview", { query: { from, to, bucketSeconds: 60 } });
  expect(overview.counts.suspended).toBe(1);

  expect(
    (
      await fetch(`${url.origin}/api/runs/${run.id}/source`, {
        headers: { Authorization: `Bearer ${token}`, Origin: "https://untrusted.example" },
      })
    ).status,
  ).toBe(403);
});
