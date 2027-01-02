import { expect, test } from "bun:test";
import { decodeBoundary, nodeIdSchema, routes } from "@loopy/contract";
import { executionKeyString, type NodeRun, type StoreEffect } from "@loopy/core";
import { Effect } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { makeLocalService } from "../src/local";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { memoryStore } from "./fixtures/stores";

const at = newRun().createdAt;

const run = Effect.runPromise;

const key = {
  runId: "run",
  nodeId: decodeBoundary(nodeIdSchema)("work"),
  scope: [{ nodeId: decodeBoundary(nodeIdSchema)("map"), index: 0 }],
};

function fixture() {
  const store = memoryStore();

  return { store, service: makeLocalService({ store, home: qualityTestRoot("query") }) };
}

function node(attempt = 1): NodeRun {
  return {
    key,
    attempt,
    maxAttempts: 3,
    status: "succeeded",
    startedAt: at,
    endedAt: at,
    receipt: "finished",
    output: "x".repeat(20000),
    inputView: { state: "available", value: { name: `attempt-${attempt}` } },
  };
}

test("keyset ties, filtered counts and zero-filled fractional windows", async () => {
  const store = memoryStore();

  for (const id of ["c", "a", "b"]) {
    await run(store.createRun({ ...newRun(), id, status: "succeeded", output: null }));
  }

  const first = await run(store.queryRuns({ now: at, limit: 2 }));
  expect(first.map((run) => run.id)).toEqual(["c", "b"]);

  const second = await run(
    store.queryRuns({
      now: at,
      limit: 2,
      before: `${first[1]?.createdAt}|${first[1]?.id}`,
    }),
  );

  expect(second.map((run) => run.id)).toEqual(["a"]);

  const query = {
    from: "2026-10-15T23:59:59.500Z",
    to: "2026-10-16T00:02:59.500Z",
    bucketSeconds: 60,
  };

  const summary = await run(store.overview(query));
  expect(summary.counts.succeeded).toBe(3);
  expect(summary.buckets.map((bucket) => bucket.counts.succeeded)).toEqual([3, 0, 0]);
  expect((await run(store.overview({ ...query, slug: "absent" }))).counts.succeeded).toBe(0);
});

test("input and attempts persist, bulk reads omit input and selected detail keeps it", async () => {
  const { store, service } = fixture();
  await run(store.createRun(newRun()));
  await run(store.claim("run", "owner"));
  await run(
    store.apply({
      runId: "run",
      token: "owner",
      effects: [
        { kind: "write_node_run", nodeRun: node(1) },
        { kind: "write_node_run", nodeRun: node(2) },
      ],
    }),
  );
  expect((await run(store.getNodeRuns("run")))[0]?.inputView).toEqual({
    state: "available",
    value: { name: "attempt-2" },
  });

  const page = await run(store.nodePage("run", { scope: JSON.stringify(key.scope), limit: 1 }));

  expect(page.items[0]).not.toHaveProperty("inputView");
  expect(page.items[0]).toMatchObject({ output: null });
  expect(page.truncatedOutputs[executionKeyString(key)]).toBe(20002);
  const detail = await run(store.execution("run", executionKeyString(key)));
  expect(detail?.node.inputView).toEqual({ state: "available", value: { name: "attempt-2" } });
  expect(detail?.attempts.map((attempt) => attempt.inputView)).toEqual([
    { state: "available", value: { name: "attempt-1" } },
    { state: "available", value: { name: "attempt-2" } },
  ]);
  expect(detail?.truncatedAttempts).toEqual({ "1": 20002, "2": 20002 });

  const snapshot = decodeBoundary(routes.run.response)(await run(service.runSnapshot("run")));

  expect(snapshot.nodeRuns).toEqual([]);
  expect(await run(service.scopes("run", { parentScope: "[]" }))).toMatchObject([
    { total: 1, totalKind: "materialized", counts: { succeeded: 1 } },
  ]);

  const events = await run(service.events(await run(store.events(0, 20))));

  expect(
    events
      .filter((event) => event.entity === "node")
      .every((event) => !("inputView" in event.record)),
  ).toBe(true);
  const nodeEvent = events.find((event) => event.entity === "node");
  expect(nodeEvent).toMatchObject({ truncatedOutputBytes: 20002, record: { output: null } });
  const lazy = await run(service.event(nodeEvent?.sequence ?? 0));
  expect(lazy.record).not.toHaveProperty("inputView");
  expect(lazy.record).toMatchObject({ output: "x".repeat(20000) });
});

test("SQLite bounded scans continue through no-match pages and full log text search stays lazy", async () => {
  const { store, service } = fixture();
  await run(store.createRun(newRun()));
  await run(store.claim("run", "owner"));

  const map = decodeBoundary(nodeIdSchema)("map");

  const effects = Array.from(Array(2100).keys(), (index) => ({
    kind: "write_log" as const,
    executionKey: {
      ...key,
      scope: [{ nodeId: map, index }],
    },
    attempt: 1,
    log: { message: index === 0 ? `${"x".repeat(1100)}needle` : "hello", data: { index } },
    at,
  }));

  await run(store.apply({ runId: "run", token: "owner", effects }));
  const missing = await run(store.logPage({ limit: 50, text: "not present" }));
  expect(missing.items).toEqual([]);
  expect(missing.scanned).toBe(2000);
  expect(missing.next).not.toBeNull();

  const next = await run(
    store.logPage({
      limit: 50,
      text: "needle",
      before: missing.next ?? undefined,
    }),
  );

  expect(next.items).toHaveLength(1);
  expect(next.items[0]?.message).not.toContain("needle");
  expect(next.items[0]?.executionKey).toBe(
    effects[0] ? executionKeyString(effects[0].executionKey) : "",
  );
  expect(next.items[0]).not.toHaveProperty("data");
  const detail = await run(service.log(next.items[0]?.id ?? 0));
  expect(detail.log.message).toContain("needle");
  expect(detail.log.data).toEqual({ index: 0 });
  const newest = await run(store.logPage({ limit: 200, after: 0 }));
  expect(newest.items[0]?.id).toBe(1);
  expect(newest.items.at(-1)?.id).toBe(200);
  expect(newest.next).toBe(200);
  const events = await run(store.eventPage({ limit: 5, entity: "log" }));
  const txn = events.items[0]?.txn;
  expect(txn).toBeDefined();
  expect(
    (await run(store.eventPage({ limit: 5, txn }))).items.every((event) => event.txn === txn),
  ).toBe(true);
});

test("run lists and streamed run records preview large payloads with explicit byte counts", async () => {
  const { store, service } = fixture();
  const large = "x".repeat(100000);
  const payload = { input: { large }, output: { large } };
  await run(store.createRun({ ...newRun(), input: payload.input }));
  expect((await run(store.claim("run", "owner"))).input).toEqual(payload.input);
  const { cursor: after, epoch } = await run(store.eventCursor());
  await run(
    store.apply({
      runId: "run",
      token: "owner",
      effects: [
        { kind: "finish_run", outcome: { status: "succeeded", output: payload.output }, at },
      ],
    }),
  );

  const [row] = (await run(service.listRuns({ limit: 50 }))).runs;
  const snapshot = await run(service.runSnapshot("run"));
  const stored = await run(store.events(after, 1));
  const batch = await run(store.eventBatch({ after, epoch }));
  const replay = await run(service.events(batch!.events));
  expect(replay).toEqual(await run(service.events(stored)));

  const preview = { input: null, output: null, truncatedFields: { input: 100012, output: 100012 } };
  expect(row).toMatchObject(preview);
  expect(snapshot.run).toMatchObject(preview);
  expect(replay[0]?.record).toMatchObject(preview);
  expect(stored[0]?.record).toMatchObject(payload);
  expect(await run(service.runPayload("run"))).toEqual(payload);
});

test("catalog counts and previews honor scope, tie order and omitted UTF-8 payload sizes", async () => {
  const store = memoryStore();
  const record = { ...newRun(), status: "succeeded" as const, input: "é", output: "🍎" };

  for (const workspace of ["a", "b"]) {
    for (const slug of ["local", "shared"]) {
      await run(store.createRun({ ...record, id: workspace + slug, slug, workspace }));
    }
  }

  const definitions = [
    { slug: "local", scope: "project" },
    { slug: "shared", scope: "global" },
  ] as const;

  const catalog = await run(store.definitionRuns("a", definitions, 1, "omit"));
  const omitted = { input: null, output: null, truncatedFields: { input: 4, output: 6 } };
  expect(catalog.get("local")).toMatchObject({
    counts: { succeeded: 1 },
    latest: [{ ...omitted, id: "alocal" }],
  });
  expect(catalog.get("shared")).toMatchObject({
    counts: { succeeded: 2 },
    latest: [{ ...omitted, id: "bshared" }],
  });

  const page = await run(
    store.queryRuns({ now: record.createdAt, limit: 1, payload: "omit-input" }),
  );

  expect(page).toMatchObject([{ input: null, output: "🍎", truncatedFields: { input: 4 } }]);
});

test("attempt history, interleaved log budgets and events commit or roll back together", async () => {
  const store = memoryStore();

  const apply = (...effects: StoreEffect[]) =>
    run(store.apply({ runId: "run", token: "owner", effects }));

  const first = {
    kind: "write_log" as const,
    executionKey: key,
    attempt: 1,
    log: { message: "x".repeat(60000), data: null },
    at,
  };

  const second = { ...first, attempt: 2 };

  await run(store.createRun(newRun()));
  await run(store.claim("run", "owner"));
  await apply({ kind: "write_node_run", nodeRun: node(1) });
  store.driver.exec(
    "CREATE TRIGGER reject_finished BEFORE INSERT ON events WHEN NEW.entity='run' AND NEW.kind='finished' BEGIN SELECT RAISE(ABORT,'blocked finish'); END",
  );
  await expect(
    apply({ kind: "write_node_run", nodeRun: node(2) }, first, second, {
      kind: "finish_run",
      outcome: { status: "succeeded", output: null },
      at,
    }),
  ).rejects.toThrow("blocked finish");

  const detail = await run(store.execution("run", executionKeyString(key)));
  expect(detail?.attempts.map((attempt) => attempt.attempt)).toEqual([1]);
  expect(await run(store.getLogs("run"))).toEqual([]);
  store.driver.exec("DROP TRIGGER reject_finished");

  await apply(
    first,
    second,
    { ...first, index: 0 },
    { ...first, log: { message: "tail", data: null } },
  );
  expect(await run(store.getLogs("run"))).toMatchObject([
    { seq: 1, position: { attempt: 1, index: 0 } },
    { seq: 2, position: { attempt: 2, index: 0 } },
    { seq: 3, position: { attempt: 1, index: 1 } },
  ]);
  await expect(apply(first)).rejects.toThrow("Attempt logs exceed");
  await expect(apply(second)).rejects.toThrow("Attempt logs exceed");
});
