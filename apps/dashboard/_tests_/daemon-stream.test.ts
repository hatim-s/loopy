import { expect, test } from "bun:test";
import { decodeBoundary, executionKeyString, nodeIdSchema, routes } from "@loopy/contract";
import { makeLocalService } from "@loopy/runtime/local";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { Effect } from "effect";
import { fixture, save } from "../../../packages/compiler/_tests_/fixtures/project";
import { newRun } from "../../../packages/core/_tests_/fixtures/run";
import { serveHttp } from "../../../packages/runtime/_tests_/fixtures/http-server";
import { runFixture } from "../../../packages/runtime/_tests_/fixtures/project";
import { daemonToken, startTestDaemon } from "../../../packages/runtime/_tests_/fixtures/server";
import { fixtureStore } from "../../../packages/runtime/_tests_/fixtures/service-runtime";
import { bounded, until } from "../../../packages/runtime/_tests_/fixtures/wait";
import { localHttpBackend } from "../src/backend/local-http";
import { logPageQuery } from "../src/lib/queries";
import { resetStream } from "../src/lib/stream/apply";
import { followSession } from "../src/lib/stream/follow";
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

test("the dashboard refreshes a pending first log page while an execution is running", async () => {
  const f = fixture("live-dashboard", "run: () => null");
  const store = await fixtureStore(f.home);
  const run = { ...newRun(), workspace: f.cwd };
  const key = { runId: run.id, nodeId: decodeBoundary(nodeIdSchema)("0:command"), scope: [] };

  const query = {
    runId: run.id,
    executionKey: executionKeyString(key),
    limit: 10,
    status: "running" as const,
  };

  const otherKey = "another-execution";
  const firstRead = Promise.withResolvers<void>();
  const releaseFirstRead = Promise.withResolvers<void>();
  let heldFirstRead = false;
  let otherReads = 0;

  const base = makeLocalService({ store, home: f.home });

  const service = {
    ...base,
    globalLogs: (input) =>
      Effect.gen(function* () {
        const page = yield* base.globalLogs(input);

        if (input.executionKey === otherKey) {
          otherReads++;
        }

        if (input.executionKey === query.executionKey && !heldFirstRead) {
          heldFirstRead = true;
          expect(page.items).toEqual([]);
          firstRead.resolve();
          yield* Effect.promise(() => releaseFirstRead.promise);
        }

        return page;
      }),
  } satisfies typeof base;

  const { origin, token } = serveHttp({ service, store, cwd: f.cwd });
  const backend = localHttpBackend({ baseUrl: origin, token });
  const client = new QueryClient();
  const options = logPageQuery(backend, query, true);
  const other = logPageQuery(backend, { ...query, executionKey: otherKey }, true);

  await Effect.runPromise(store.createRun(run));
  await Effect.runPromise(store.claim(run.id, "dashboard-owner"));
  await Effect.runPromise(
    store.apply({
      runId: run.id,
      token: "dashboard-owner",
      effects: [
        {
          kind: "write_node_run",
          nodeRun: {
            key,
            attempt: 1,
            maxAttempts: 1,
            status: "running",
            receipt: "started",
            startedAt: run.createdAt,
          },
        },
      ],
    }),
  );

  let stopWatching: (() => void) | undefined;
  const stopWatchingOther = new QueryObserver(client, other).subscribe(() => undefined);
  const controller = new AbortController();
  const connected = Promise.withResolvers<void>();

  const following = followSession({
    client,
    backend,
    signal: controller.signal,
    onState: (state) => {
      if (state === "live") {
        connected.resolve();
      }
    },
  });

  try {
    await bounded(connected.promise, "dashboard event subscription", 5000);
    stopWatching = new QueryObserver(client, options).subscribe(() => undefined);
    await bounded(firstRead.promise, "dashboard log request to read before the event", 5000);
    expect(client.getQueryData(options.queryKey)).toBeUndefined();

    const otherReadsBefore = otherReads;
    const output = `<script>fixture</script>\n${"🚦".repeat(1100)}\nsearchable tail`;
    await Effect.runPromise(
      store.apply({
        runId: run.id,
        token: "dashboard-owner",
        effects: [
          {
            kind: "write_log",
            executionKey: key,
            attempt: 1,
            log: { message: "stdout", data: output },
            at: run.createdAt,
          },
        ],
      }),
    );

    await until(
      "the matching log event to invalidate the pending page",
      () => client.getQueryState(options.queryKey)?.isInvalidated,
    );
    releaseFirstRead.resolve();

    const row = await until(
      "the dashboard query to show the live line",
      () => client.getQueryData(options.queryKey)?.items[0],
      { timeoutMs: 5000 },
    );

    expect(row).toMatchObject({
      message: "stdout",
      textPreview: Array.from(output).slice(0, 1024).join(""),
    });
    expect(otherReads).toBe(otherReadsBefore);
    expect((await backend.call("run", { params: { id: run.id } })).nodeRuns[0]?.status).toBe(
      "running",
    );
    expect((await backend.call("log", { params: { id: row.id } })).log.data).toBe(output);

    const filtered = await backend.call("globalLogs", {
      query: { ...query, text: "SEARCHABLE TAIL" },
    });

    expect(filtered.items.map((item) => item.id)).toEqual([row.id]);

    await Effect.runPromise(
      store.apply({
        runId: run.id,
        token: "dashboard-owner",
        effects: [
          { kind: "finish_run", outcome: { status: "succeeded", output: null }, at: run.createdAt },
        ],
      }),
    );
    await until(
      "the row to leave the running log filter on completion",
      () => client.getQueryData(options.queryKey)?.items.length === 0,
    );
  } finally {
    releaseFirstRead.resolve();
    controller.abort();
    await following;
    stopWatchingOther();
    stopWatching?.();
    resetStream(client);
    client.clear();
  }
});
