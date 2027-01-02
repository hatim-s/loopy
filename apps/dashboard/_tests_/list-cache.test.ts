import { expect, test } from "bun:test";
import { encodeRunCursor, type RunPage, type RunSnapshotView, type RunView } from "@loopy/contract";
import { QueryClient } from "@tanstack/react-query";
import { keys } from "../src/lib/keys";
import { applyBatch } from "../src/lib/stream/apply";
import { applyToSnapshot } from "../src/lib/stream/snapshot";
import {
  AT,
  event,
  hookEvent,
  list,
  page,
  rows,
  run,
  runEvent,
  running,
  snapshot,
} from "./stream-fixtures";

const queuedList = list({ status: "queued" });

const runningList = list({ status: "running" });

const heartbeat: RunView = { ...running, updatedAt: "2026-10-17T10:00:02.000Z" };

function cache() {
  const client = new QueryClient();
  client.setQueryData(keys.run(run.id), snapshot());
  client.setQueryData(queuedList, page([run]));
  client.setQueryData(runningList, page([]));
  client.setQueryData(keys.loopies, []);

  return client;
}

test("a run leaving the queue reconciles lists once even if the detail page receives a heartbeat first", () => {
  for (const heartbeatFirst of [true, false]) {
    const client = cache();

    const detailHeartbeat = () =>
      client.setQueryData<RunSnapshotView>(
        keys.run(run.id),
        (current) => current && applyToSnapshot(current, runEvent(12, heartbeat, "heartbeat")),
      );

    if (heartbeatFirst) {
      detailHeartbeat();
    }

    applyBatch(client, [runEvent(11, running)]);

    if (!heartbeatFirst) {
      detailHeartbeat();
    }

    expect(client.getQueryState(runningList)?.isInvalidated).toBe(true);
    expect(client.getQueryState(queuedList)?.isInvalidated).toBe(false);
    expect(client.getQueryData<RunSnapshotView>(keys.run(run.id))?.cursor).toBe(12);
    expect(client.getQueryState(keys.loopies)?.isInvalidated).toBe(true);

    // A replay of the same transaction plus a heartbeat changes no list again.
    client.setQueryData(runningList, page([running]));
    client.setQueryData(keys.loopies, []);
    applyBatch(client, [runEvent(12, heartbeat, "heartbeat"), runEvent(11, running)]);

    expect(client.getQueryData<RunPage>(queuedList)?.runs).toEqual([]);
    expect(client.getQueryData<RunPage>(runningList)?.runs).toEqual([heartbeat]);
    expect(client.getQueryState(runningList)?.isInvalidated).toBe(false);
    expect(client.getQueryState(keys.loopies)?.isInvalidated).toBe(false);
    expect(client.getQueryData<RunSnapshotView>(keys.run(run.id))?.run).toEqual(heartbeat);
  }
});

test("a newly loaded list accepts earlier events from its own cursor", () => {
  const client = new QueryClient();
  client.setQueryData(queuedList, page([run]));
  applyBatch(client, [runEvent(12, running)]);
  expect(rows(client, queuedList)).toEqual([]);

  client.removeQueries({ queryKey: queuedList });
  client.setQueryData(queuedList, page([run]));
  applyBatch(client, [runEvent(11, running)]);
  expect(rows(client, queuedList)).toEqual([]);
});

test("an older page ignores new runs and breaks timestamp ties at the cursor id", () => {
  const client = new QueryClient();
  const key = list({ before: encodeRunCursor(run) });
  client.setQueryData(key, page([]));

  applyBatch(client, [
    runEvent(11, { ...running, id: "run-2" }),
    runEvent(12, running),
    runEvent(13, { ...running, id: "run-new", createdAt: running.updatedAt }),
  ]);
  expect(client.getQueryState(key)?.isInvalidated).toBe(false);

  applyBatch(client, [runEvent(14, { ...running, id: "run-0" })]);
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
});

test("the displayed run page keeps its next cursor after the oldest row leaves", () => {
  const client = new QueryClient();
  const key = keys.runPage({ status: "queued", limit: 1 });
  const cursor = encodeRunCursor(run);
  client.setQueryData(key, { runs: [run], next: cursor });
  applyBatch(client, [runEvent(11, running)]);
  expect(client.getQueryData<RunPage>(key)).toEqual({ runs: [], next: cursor });
  client.clear();
});

test("a run event replaces the snapshot run and every list entry for that run", () => {
  const client = new QueryClient();
  const other = { ...run, id: "run-2" };
  client.setQueryData(keys.run("run-1"), snapshot());
  client.setQueryData(list(), page([run, other]));
  client.setQueryData(list({ slug: "triage" }), page([run]));

  applyBatch(client, [runEvent(11, running)]);

  expect(client.getQueryData<RunSnapshotView>(keys.run("run-1"))?.run).toEqual(running);
  expect(rows(client, list())).toEqual([running, other]);
  expect(rows(client, list({ slug: "triage" }))).toEqual([running]);
});

test("a list keeps a run that is newer than the event", () => {
  const client = new QueryClient();
  client.setQueryData(list(), page([running]));

  applyBatch(client, [runEvent(11, run)]);

  expect(rows(client, list())).toEqual([running]);
});

test("old hook replay cannot resurrect waitingOn after a newer run event", () => {
  const client = new QueryClient();
  client.setQueryData(list(), page([run]));
  applyBatch(client, [runEvent(20, run)]);
  applyBatch(client, [hookEvent(11, "created")]);
  expect(rows(client, list())?.[0]?.waitingOn).toBeNull();
});

test("hook updates preserve snapshot expiry in lists and reject older timestamps", () => {
  const client = new QueryClient();

  const waitingRun: RunView = {
    ...run,
    waitingOn: {
      hook: "approve",
      token: "tok",
      seq: 1,
      since: AT,
      expiresAt: "2026-10-17T11:00:00.000Z",
    },
  };

  client.setQueryData(keys.run(run.id), snapshot({ run: waitingRun }));
  client.setQueryData(list(), page([waitingRun]));
  applyBatch(client, [hookEvent(12, "created")]);
  expect(rows(client, list())?.[0]?.waitingOn?.expiresAt).toBe("2026-10-17T11:00:00.000Z");
  applyBatch(client, [runEvent(13, running), hookEvent(14, "created")]);
  expect(rows(client, list())?.[0]?.waitingOn).toBeNull();
  expect(client.getQueryData<RunSnapshotView>(keys.run(run.id))?.run.waitingOn).toBeNull();
});

test("hook creation updates only lists containing its run", () => {
  const client = new QueryClient();
  const other = list({ slug: "other" });
  client.setQueryData(list(), page([run]));
  client.setQueryData(other, page([{ ...run, id: "other" }]));
  applyBatch(client, [hookEvent(11, "created")]);
  expect(rows(client, list())?.[0]?.waitingOn?.token).toBe("tok");
  expect(rows(client, other)?.[0]?.waitingOn).toBeNull();
});

const awaiting = { status: "suspended", waiting: true } as const;

const waiting: RunView = {
  ...run,
  status: "suspended",
  wakeAt: null,
  waitingOn: { hook: "approve", token: "tok", seq: 1, expiresAt: null, since: AT },
};

test("a resolved hook clears the awaiting row in place, without a refetch", () => {
  const client = new QueryClient();
  client.setQueryData(list(awaiting), page([waiting]));

  applyBatch(client, [hookEvent(11, "resolved")]);

  expect(rows(client, list(awaiting))?.map((item) => [item.id, item.waitingOn])).toEqual([
    ["run-1", null],
  ]);
  expect(client.getQueryState(list(awaiting))?.isInvalidated).toBe(false);
});

test("a run entering a status refetches the lists for that status that lack it", () => {
  const client = new QueryClient();
  const other = { ...waiting, id: "run-2" };
  client.setQueryData(list(awaiting), page([other]));
  client.setQueryData(list({ status: "suspended", slug: "triage" }), page([waiting]));
  client.setQueryData(list({ status: "failed" }), page([]));

  applyBatch(client, [runEvent(11, waiting, "suspended")]);

  expect(client.getQueryState(list(awaiting))?.isInvalidated).toBe(true);
  expect(client.getQueryState(list({ status: "suspended", slug: "triage" }))?.isInvalidated).toBe(
    false,
  );
  expect(client.getQueryState(list({ status: "failed" }))?.isInvalidated).toBe(false);
});

test("an unseen run invalidates matching lists once per fresh batch", () => {
  const client = new QueryClient();
  const matching = list({ status: "running", slug: run.slug });
  const wider = list({ status: "running" });
  const unrelated = list({ status: "running", slug: "other" });
  client.setQueryData(matching, page([]));
  client.setQueryData(wider, page([]));
  client.setQueryData(unrelated, page([]));
  const batch = [runEvent(11, running), runEvent(12, running)];
  applyBatch(client, batch);
  expect(client.getQueryState(matching)?.isInvalidated).toBe(true);
  expect(client.getQueryState(wider)?.isInvalidated).toBe(true);
  expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false);
  expect(client.getQueryData(keys.run(run.id))).toBeUndefined();
  client.setQueryData(matching, page([]));
  client.setQueryData(wider, page([]));
  applyBatch(client, batch);
  expect(client.getQueryState(matching)?.isInvalidated).toBe(false);
  expect(client.getQueryState(wider)?.isInvalidated).toBe(false);
});

test("status transitions and schedule events invalidate summaries once while heartbeat and replay do not", () => {
  const client = new QueryClient();
  client.setQueryData(keys.loopies, []);
  client.setQueryData(keys.catalog, [
    { slug: run.slug, workspace: run.workspace, scope: "project", description: "Earlier" },
  ]);
  client.setQueryData(keys.scheduleOverview, { workspaces: [], active: 0, next: [] });
  client.setQueryData(list(), page([run]));

  const schedule = event(13, {
    entity: "schedule",
    kind: "deleted",
    runId: null,
    record: { workspace: "/work", slug: "triage" },
  });

  applyBatch(client, [runEvent(11, running), runEvent(12, waiting), schedule]);
  expect(client.getQueryState(keys.loopies)?.isInvalidated).toBe(true);
  expect(client.getQueryState(keys.catalog)?.isInvalidated).toBe(true);
  expect(client.getQueryState(keys.scheduleOverview)?.isInvalidated).toBe(true);
  client.setQueryData(keys.loopies, []);
  client.setQueryData(keys.catalog, [
    { slug: run.slug, workspace: run.workspace, scope: "project", description: "Earlier" },
  ]);
  client.setQueryData(keys.scheduleOverview, { workspaces: [], active: 0, next: [] });
  applyBatch(client, [schedule, runEvent(11, running), runEvent(14, waiting, "heartbeat")]);
  expect(client.getQueryState(keys.loopies)?.isInvalidated).toBe(false);
  expect(client.getQueryState(keys.catalog)?.isInvalidated).toBe(false);
  expect(client.getQueryState(keys.scheduleOverview)?.isInvalidated).toBe(false);
  applyBatch(client, [{ ...schedule, sequence: 15 }]);
  expect(client.getQueryState(keys.loopies)?.isInvalidated).toBe(true);
  expect(client.getQueryState(keys.catalog)?.isInvalidated).toBe(true);
  expect(client.getQueryState(keys.scheduleOverview)?.isInvalidated).toBe(true);
});
