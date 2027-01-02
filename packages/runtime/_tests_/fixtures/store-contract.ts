import { describe, expect, test } from "bun:test";
import { type DashboardReader, nodeIdSchema } from "@loopy/contract";
import {
  type NodeRun,
  OwnershipError,
  type RunOutcome,
  type Store,
  type StoreEffect,
} from "@loopy/core";
import { Schema } from "effect";
import { newRun } from "../../../core/_tests_/fixtures/run";
import { runAt } from "./clock";
import { storeRecordContract } from "./store-record-contract";
import { storeScheduleContract } from "./store-schedule-contract";

type ContractStore = Store & DashboardReader;

export type StoreFactory = (options?: {
  leaseMs?: number;
}) => ContractStore | Promise<ContractStore>;

const at = newRun().createdAt;

const run = runAt(() => Date.parse(at));

const OUTCOMES: RunOutcome[] = [
  { status: "succeeded", output: 42 },
  { status: "failed", error: "Failed. Fix it." },
  { status: "cancelled" },
];

function runningNode(): NodeRun {
  return {
    key: { runId: "run", nodeId: Schema.decodeUnknownSync(nodeIdSchema)("0:code"), scope: [] },
    attempt: 1,
    maxAttempts: 3,
    startedAt: at,
    status: "running",
    receipt: "none",
  };
}

const apply = (store: Store, token: string, ...effects: StoreEffect[]) =>
  run(store.apply({ runId: "run", token, effects }));

const suspend = (store: Store, token: string, wakeAt: string | null = null) =>
  apply(store, token, { kind: "suspend_run", wakeAt });

const finish = (store: Store, token: string, outcome: RunOutcome) =>
  apply(store, token, { kind: "finish_run", outcome, at });

export function storeContract(name: string, makeStore: StoreFactory) {
  describe(name, () => {
    storeRecordContract(makeStore);
    storeScheduleContract(makeStore);

    async function fixture() {
      const store = await makeStore();
      await run(store.createRun(newRun()));

      return store;
    }

    test("nextWakeAt returns the earliest suspended unowned wake and excludes all other states", async () => {
      const store = await makeStore();
      expect(await run(store.nextWakeAt())).toBeUndefined();
      await run(store.createRun({ ...newRun(), id: "queued" }));
      await run(store.createRun({ ...newRun(), id: "done", status: "succeeded", output: null }));
      await run(store.createRun({ ...newRun(), id: "no-wake", status: "suspended", wakeAt: null }));
      await run(
        store.createRun({
          ...newRun(),
          id: "owned",
          status: "suspended",
          wakeAt: at,
          owner: { token: "owner", host: "test", pid: 0, heartbeatAt: at },
        }),
      );
      expect(await run(store.nextWakeAt())).toBeUndefined();
      const early = "2026-10-16T00:01:00.000Z";
      await run(
        store.createRun({
          ...newRun(),
          id: "late",
          status: "suspended",
          wakeAt: "2026-10-16T00:02:00.000Z",
        }),
      );
      await run(store.createRun({ ...newRun(), id: "early", status: "suspended", wakeAt: early }));
      expect(await run(store.nextWakeAt())).toBe(early);
      await run(store.claim("early", "owner"));
      expect(await run(store.nextWakeAt())).toBe("2026-10-16T00:02:00.000Z");
    });

    test("rate limits share a fixed window and reset at its boundary", async () => {
      const store = await makeStore();
      const retryAt = "2026-10-16T00:01:00.000Z";
      expect(
        await Promise.all(
          Array.from({ length: 3 }, () => run(store.acquireRateLimit("codex", 2, 60_000, at))),
        ),
      ).toEqual([{ ok: true }, { ok: true }, { ok: false, retryAt }]);
      expect(await run(store.acquireRateLimit("gh", 2, 60_000, at))).toEqual({
        ok: true,
      });
      expect(
        await run(store.acquireRateLimit("codex", 2, 60_000, "2026-10-16T00:00:59.999Z")),
      ).toEqual({
        ok: false,
        retryAt,
      });
      expect(await run(store.acquireRateLimit("codex", 2, 60_000, retryAt))).toEqual({
        ok: true,
      });
    });

    test("global cursor survives pruning and agrees with run snapshots", async () => {
      const store = await makeStore();
      const initial = await run(store.eventCursor());
      expect(initial).toEqual({ cursor: 0, epoch: await run(store.epoch()) });
      await run(store.createRun(newRun()));
      await run(store.createRun({ ...newRun(), id: "other" }));
      const current = await run(store.eventCursor());
      expect(current).toEqual({ cursor: 2, epoch: initial.epoch });
      expect((await run(store.events(0, 100))).at(-1)?.sequence).toBe(current.cursor);
      expect(await run(store.dashboardSnapshot("run"))).toMatchObject(current);
      expect(await run(store.pruneEvents("2100-01-01T00:00:00.000Z"))).toBe(2);
      expect(await run(store.events(0, 100))).toEqual([]);
      expect(await run(store.eventCursor())).toEqual(current);
      await run(store.createRun({ ...newRun(), id: "after-pruning" }));
      expect(await run(store.eventCursor())).toEqual({
        cursor: 3,
        epoch: initial.epoch,
      });
    });

    test("claim heartbeat suspend release and reclaim follow the state machine", async () => {
      const store = await fixture();
      expect(await run(store.heartbeat("run", "owner"))).toBe(false);
      const claimed = await run(store.claim("run", "owner"));
      expect(claimed).toMatchObject({ status: "running", owner: { token: "owner" } });
      expect(await run(store.heartbeat("run", "owner"))).toBe(true);
      await expect(run(store.claim("run", "other"))).rejects.toBeInstanceOf(OwnershipError);
      await suspend(store, "owner", at);
      await expect(suspend(store, "owner")).rejects.toThrow("cannot transition from 'suspended'");
      await expect(finish(store, "owner", { status: "succeeded", output: 42 })).rejects.toThrow(
        "cannot transition from 'suspended'",
      );
      await run(store.release("run", "owner"));
      expect((await run(store.getRun("run")))?.owner).toBeUndefined();
      expect((await run(store.claim("run", "next"))).status).toBe("running");
    });

    test("release of a running run suspends it at release time and permits reclaim", async () => {
      const store = await fixture();
      await run(store.claim("run", "owner"));
      const releasedAt = "2026-10-16T00:00:30.000Z";
      const atRelease = runAt(() => Date.parse(releasedAt));
      await atRelease(store.release("run", "owner"));
      const record = await atRelease(store.getRun("run"));
      expect(record).toMatchObject({
        status: "suspended",
        wakeAt: releasedAt,
        updatedAt: releasedAt,
      });
      expect(record?.owner).toBeUndefined();
      expect(await atRelease(store.dueRuns(at, 100))).toEqual([]);
      expect((await atRelease(store.dueRuns(releasedAt, 100))).map((due) => due.id)).toEqual([
        "run",
      ]);
      expect((await atRelease(store.claim("run", "next"))).status).toBe("running");
    });

    for (const outcome of OUTCOMES) {
      test(`terminal ${outcome.status} cannot be overwritten or suspended`, async () => {
        const store = await fixture();
        await run(store.claim("run", "owner"));
        await finish(store, "owner", outcome);
        await expect(finish(store, "owner", outcome)).rejects.toThrow(
          `cannot transition from '${outcome.status}'`,
        );
        await expect(suspend(store, "owner")).rejects.toThrow(
          `cannot transition from '${outcome.status}'`,
        );
        expect(await run(store.getRun("run"))).toMatchObject(outcome);
        await run(store.release("run", "owner"));
        await expect(run(store.claim("run", "owner"))).rejects.toThrow("cannot be claimed");
      });
    }

    test("ownership fences stale writes and heartbeat reports lost ownership", async () => {
      const store = await fixture();
      await run(store.claim("run", "old"));
      await suspend(store, "old");
      await run(store.release("run", "old"));
      await run(store.claim("run", "new"));
      expect(await run(store.heartbeat("run", "old"))).toBe(false);

      const node = runningNode();

      await expect(run(store.release("run", "old"))).rejects.toBeInstanceOf(OwnershipError);

      const writes: StoreEffect[] = [
        { kind: "suspend_run", wakeAt: null },
        { kind: "write_node_run", nodeRun: node },
        {
          kind: "write_log",
          executionKey: node.key,
          attempt: 1,
          log: { message: "hello", data: null },
          at,
        },
        { kind: "finish_run", outcome: { status: "cancelled" }, at },
      ];

      for (const write of writes) {
        await expect(apply(store, "old", write)).rejects.toBeInstanceOf(OwnershipError);
      }
    });

    test("wake rejects live ownership and terminal runs without publishing mutations", async () => {
      const store = await fixture();
      expect(await run(store.wakeRun("missing", at))).toBe("not_found");
      expect(await run(store.wakeRun("run", at))).toBeUndefined();
      await run(store.claim("run", "owner"));
      const cursor = await run(store.eventCursor());
      expect(await run(store.wakeRun("run", at))).toBe("owned_elsewhere");
      expect(await run(store.eventCursor())).toEqual(cursor);
      await finish(store, "owner", { status: "succeeded", output: null });
      await run(store.release("run", "owner"));
      expect(await run(store.wakeRun("run", at))).toBe("not_claimable");
    });

    test("atomic effects roll back node writes, finish and outbox on failure", async () => {
      const store = await fixture();
      await run(store.claim("run", "owner"));

      const node = runningNode();

      const writes: StoreEffect[] = [
        { kind: "write_node_run", nodeRun: node },
        { kind: "finish_run", outcome: { status: "succeeded", output: 3 }, at },
      ];

      const before = await run(store.events(0, 100));
      await expect(
        apply(store, "owner", ...writes, {
          kind: "write_node_run",
          nodeRun: { ...node, status: "succeeded", output: "x".repeat(1024 * 1024), endedAt: at },
        }),
      ).rejects.toThrow("1 MiB");
      expect(await run(store.getNodeRuns("run"))).toEqual([]);
      expect(await run(store.events(0, 100))).toEqual(before);
      expect((await run(store.getRun("run")))?.status).toBe("running");
      await apply(store, "owner", ...writes);
      expect(await run(store.getNodeRuns("run"))).toEqual([node]);
      const events = (await run(store.events(0, 100))).slice(before.length);
      expect(events.map((event) => event.entity)).toEqual(["node", "run"]);
      expect(new Set(events.map((event) => event.txn)).size).toBe(1);
      await expect(apply(store, "old")).rejects.toBeInstanceOf(OwnershipError);
    });
  });
}
