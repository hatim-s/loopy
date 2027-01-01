import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { nodeIdSchema, PAGE_LIMIT } from "@loopy/contract";
import type { AttemptLog, ExecutionKey, NodeRun, Store, StoreEffect } from "@loopy/core";
import { Effect, Schema } from "effect";
import { newRun, runIn } from "../../../core/_tests_/fixtures/run";
import { runAt } from "./clock";
import type { StoreFactory } from "./store-contract";

const at = newRun().createdAt;

const run = runAt(() => Date.parse(at));

const apply = (store: Store, ...effects: StoreEffect[]) =>
  run(store.apply({ runId: "run", token: "owner", effects }));

const nodeId = Schema.decodeUnknownSync(nodeIdSchema);

const key = { runId: "run", nodeId: nodeId("0:code"), scope: [] };

const node: Extract<NodeRun, { status: "succeeded" }> = {
  key,
  attempt: 1,
  maxAttempts: 3,
  startedAt: at,
  status: "succeeded",
  output: { nested: [1] },
  endedAt: at,
  receipt: "finished",
};

export function storeRecordContract(makeStore: StoreFactory) {
  async function claimedStore() {
    const store = await makeStore();
    await run(store.createRun(newRun()));
    await run(store.claim("run", "owner"));

    return store;
  }

  test("run, node and log inputs and returned views isolate nested records", async () => {
    const store = await makeStore();
    const record = newRun();
    await run(store.createRun(record));
    record.input = { changed: true };

    const [due] = await run(store.dueRuns(at, 100));
    assert.ok(due);
    due.input = null;
    due.status = "failed";
    const claimed = await run(store.claim("run", "owner"));
    claimed.input = null;
    claimed.status = "failed";

    const write = structuredClone(node);
    const log: AttemptLog = { message: "hello", data: { nested: [1] } };
    await apply(
      store,
      { kind: "write_node_run", nodeRun: write },
      { kind: "write_log", executionKey: structuredClone(key), attempt: 1, at, log },
    );
    write.output = null;
    write.key.scope.push({ nodeId: key.nodeId, index: 2 });
    log.data = null;

    const [listed] = await run(store.queryRuns({ limit: 200, now: at }));
    const snapshot = await run(store.dashboardSnapshot("run"));
    assert.ok(snapshot);
    snapshot.nodeRuns.splice(0);

    for (const view of [await run(store.getRun("run")), listed, snapshot.run]) {
      assert.ok(view);
      view.input = null;
      view.status = "failed";
    }

    const [stored] = await run(store.getNodeRuns("run"));
    const [line] = await run(store.getLogs("run"));
    assert.ok(stored?.status === "succeeded" && line);
    stored.output = null;
    stored.key.scope.push({ nodeId: key.nodeId, index: 3 });
    line.data = null;
    line.message = "changed";

    expect(await run(store.getRun("run"))).toMatchObject({
      input: { value: 42 },
      status: "running",
    });
    expect(await run(store.getNodeRuns("run"))).toEqual([node]);
    expect(await run(store.getLogs("run"))).toMatchObject([
      { message: "hello", data: { nested: [1] } },
    ]);
    const outcome = { status: "succeeded" as const, output: { nested: [1] } };
    await apply(store, { kind: "finish_run", outcome, at });
    outcome.output.nested.push(2);
    expect(await run(store.getRun("run"))).toMatchObject({ output: { nested: [1] } });
    await run(store.release("run", "owner"));
    const terminal = await run(store.getRun("run"));

    assert.ok(terminal?.status === "succeeded");
    terminal.output = null;

    expect(await run(store.getRun("run"))).toMatchObject({ output: { nested: [1] } });
  });

  test("log pages cap every limit at the page limit and reject nonpositive limits", async () => {
    const store = await claimedStore();

    const effects: StoreEffect[] = Array.from({ length: PAGE_LIMIT + 1 }, () => ({
      kind: "write_log",
      executionKey: key,
      attempt: 1,
      at,
      log: { message: "line", data: null },
    }));

    await apply(store, ...effects);

    expect(await run(store.getLogs("run", 0, PAGE_LIMIT + 1))).toHaveLength(PAGE_LIMIT);
    expect(await run(Effect.flip(store.getLogs("run", 0, 0)))).toMatchObject({
      reason: "rejected",
    });
  });

  test("due runs filter terminal, future, indefinite and owned states", async () => {
    const store = await makeStore();

    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      await run(store.createRun(runIn(status, { ...newRun(), id: status })));
    }

    const future = "2026-10-16T00:00:01.000Z";

    for (const [id, wakeAt] of [
      ["indefinite", null],
      ["due", at],
      ["future", future],
    ] as const) {
      await run(store.createRun({ ...newRun(), id }));
      await run(store.claim(id, "owner"));
      await run(
        store.apply({ runId: id, token: "owner", effects: [{ kind: "suspend_run", wakeAt }] }),
      );
      await run(store.release(id, "owner"));
    }

    await run(store.createRun({ ...newRun(), id: "owned" }));
    await run(store.claim("owned", "owner"));
    await run(store.createRun({ ...newRun(), id: "queued" }));

    const due = async (now: string) =>
      (await run(store.dueRuns(now, 100))).map((record) => record.id);

    expect(await due(at)).toEqual(["due", "queued"]);
    expect(await due(future)).toEqual(["due", "future", "queued"]);
  });

  test("due runs sort chronologically across timestamp offsets", async () => {
    const store = await makeStore();
    await run(store.createRun({ ...newRun(), id: "later", createdAt: "2026-10-16T01:00:00.000Z" }));
    await run(
      store.createRun({ ...newRun(), id: "earlier", createdAt: "2026-10-16T05:00:00+05:00" }),
    );
    expect((await run(store.dueRuns(at, 100))).map((run) => run.id)).toEqual(["earlier", "later"]);
    expect((await run(store.getRun("earlier")))?.createdAt).toBe(at);
  });

  test("run, node and log timestamp writes normalize UTC and due comparisons accept offsets", async () => {
    const store = await makeStore();
    const offset = "2026-10-16T05:00:00+05:00";
    await run(
      store.createRun({
        ...newRun(),
        createdAt: offset,
        updatedAt: offset,
        status: "suspended",
        wakeAt: offset,
        owner: { token: "owner", host: "test", pid: 1, heartbeatAt: offset },
      }),
    );
    expect(await run(store.getRun("run"))).toMatchObject({
      createdAt: at,
      updatedAt: at,
      wakeAt: at,
      owner: { heartbeatAt: at },
    });
    await run(store.release("run", "owner"));
    expect((await run(store.dueRuns(offset, 100))).map((run) => run.id)).toEqual(["run"]);
    await run(store.claim("run", "owner"));
    await apply(
      store,
      {
        kind: "write_node_run",
        nodeRun: {
          key,
          attempt: 1,
          maxAttempts: 3,
          receipt: "finished",
          startedAt: offset,
          endedAt: offset,
          status: "retrying",
          error: { code: "execution", message: "retry" },
          nextRetryAt: offset,
        },
      },
      {
        kind: "write_log",
        executionKey: key,
        attempt: 1,
        log: { message: "hello", data: null },
        at: offset,
      },
    );
    expect(await run(store.getNodeRuns("run"))).toMatchObject([
      { startedAt: at, endedAt: at, nextRetryAt: at },
    ]);
    expect(await run(store.getLogs("run"))).toMatchObject([{ at }]);
    await apply(store, { kind: "suspend_run", wakeAt: offset });
    await run(store.release("run", "owner"));
    expect(await run(store.getRun("run"))).toMatchObject({ wakeAt: at });
    expect(await run(store.dueRuns("2026-10-16T04:59:59+05:00", 100))).toEqual([]);
    expect((await run(store.dueRuns(offset, 100))).map((run) => run.id)).toEqual(["run"]);
  });

  test("a rescued run reports uncertain executions outside the root snapshot page", async () => {
    const store = await claimedStore();
    expect((await run(store.dashboardSnapshot("run")))?.hasUncertainExecutions).toBe(false);

    const nested: NodeRun = {
      key: {
        ...key,
        scope: [{ nodeId: nodeId("outer"), index: 2 }],
      },
      attempt: 1,
      maxAttempts: 1,
      receipt: "finished",
      startedAt: at,
      endedAt: at,
      status: "failed",
      error: { code: "uncertain", message: "Worker lost" },
    };

    await apply(
      store,
      { kind: "write_node_run", nodeRun: nested },
      { kind: "finish_run", at, outcome: { status: "succeeded", output: { rescued: true } } },
    );
    expect(await run(store.dashboardSnapshot("run"))).toMatchObject({
      run: { status: "succeeded" },
      nodeRuns: [],
      hasUncertainExecutions: true,
    });
  });

  test("targeted node reads preserve ordered scopes and detach nested data", async () => {
    const store = await claimedStore();

    const scopedKey: ExecutionKey = {
      runId: "run",
      nodeId: nodeId("work"),
      scope: [
        { nodeId: nodeId("outer"), index: 1 },
        { nodeId: nodeId("inner"), index: 2 },
      ],
    };

    const scopedNode = { ...node, key: scopedKey, maxAttempts: 2, output: { nested: [42] } };
    await apply(store, { kind: "write_node_run", nodeRun: scopedNode });
    expect(await run(store.getNodeRun({ ...scopedKey, runId: "missing" }))).toBeUndefined();
    expect(
      await run(store.getNodeRun({ ...scopedKey, scope: [...scopedKey.scope].reverse() })),
    ).toBeUndefined();
    expect(
      await run(
        store.getNodeRun({
          ...scopedKey,
          scope: [{ nodeId: nodeId("outer"), index: 0 }, ...scopedKey.scope.slice(1)],
        }),
      ),
    ).toBeUndefined();
    const read = await run(store.getNodeRun(scopedKey));
    expect(read).toEqual(scopedNode);

    assert.ok(read?.status === "succeeded");

    read.key.scope.reverse();
    read.output = { nested: [0] };
    expect(await run(store.getNodeRun(scopedKey))).toEqual(scopedNode);
  });
}
