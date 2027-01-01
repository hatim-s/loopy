import { expect, jest, test } from "bun:test";
import {
  decodeBoundary,
  executionKeyString,
  type NodeRun,
  nodeRunSchema,
  PAGE_LIMIT,
  type RunSnapshotView,
  type RunView,
  type ServerEvent,
} from "@loopy/contract";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { EventSubscription, StreamState } from "../src/backend/backend";
import { keys } from "../src/lib/keys";
import {
  eventPageQuery,
  executionPageQuery,
  executionQuery,
  logPageQuery,
  runQuery,
  scopesQuery,
} from "../src/lib/queries";
import { applyBatch, resetStream } from "../src/lib/stream/apply";
import { followSession } from "../src/lib/stream/follow";
import { applyRunView } from "../src/lib/stream/run-lists";
import { applyToSnapshot } from "../src/lib/stream/snapshot";
import { stubBackend } from "./backend-stub";
import {
  AT,
  event,
  hook,
  hookEvent,
  logEvent,
  run,
  runEvent,
  running,
  snapshot,
} from "./stream-fixtures";

function nodeEvent(sequence: number, index: string | number, attempt: number, status: string) {
  const record: NodeRun = decodeBoundary(nodeRunSchema)({
    key: { runId: run.id, nodeId: `1:classify-${index}`, scope: [] },
    attempt,
    maxAttempts: 3,
    startedAt: AT,
    receipt: "started",
    status,
    ...(status === "retrying"
      ? { error: { code: "exit", message: "boom" }, endedAt: AT, nextRetryAt: AT }
      : status === "succeeded"
        ? { output: null, endedAt: AT }
        : {}),
  });

  return {
    sequence,
    at: AT,
    txn: `t${sequence}`,
    entity: "node",
    kind: record.status,
    runId: run.id,
    record,
  } satisfies ServerEvent;
}

test("a nested uncertain attempt stays visible after the run recovers", () => {
  const record = decodeBoundary(nodeRunSchema)({
    key: { runId: run.id, nodeId: "1:work", scope: [{ nodeId: "0:map", index: 1 }] },
    attempt: 1,
    maxAttempts: 1,
    startedAt: AT,
    endedAt: AT,
    status: "failed",
    error: { code: "uncertain", message: "Worker stopped" },
    receipt: "finished",
  });

  const failure = event(11, { entity: "node", kind: "failed", runId: run.id, record });
  const finished = runEvent(12, { ...running, status: "succeeded", output: null });
  const result = applyToSnapshot(applyToSnapshot(snapshot(), failure), finished);
  expect(result).toMatchObject({
    hasUncertainExecutions: true,
    nodeRuns: [],
    run: { status: "succeeded" },
  });
});

test("node events keep one record per execution key at its latest attempt", () => {
  const next = [
    nodeEvent(11, 0, 1, "running"),
    nodeEvent(12, 1, 1, "running"),
    nodeEvent(13, 0, 1, "retrying"),
    nodeEvent(14, 0, 2, "running"),
    nodeEvent(15, 0, 2, "succeeded"),
    // A replay of an applied event is already part of the snapshot and must not regress it.
    nodeEvent(13, 0, 1, "retrying"),
  ].reduce(applyToSnapshot, snapshot());

  expect(
    next.nodeRuns.map((record) => [String(record.key.nodeId), record.attempt, record.status]),
  ).toEqual([
    ["1:classify-0", 2, "succeeded"],
    ["1:classify-1", 1, "running"],
  ]);
  expect(next.cursor).toBe(15);
});

test("a streamed update replaces keys in SQLite byte order, including supplementary characters", () => {
  // The BMP character precedes the supplementary character in UTF-8. JavaScript sorts them in reverse.
  const first = nodeEvent(11, "\uE000", 1, "running");
  const second = nodeEvent(12, "\u{1F4A1}", 1, "running");
  const update = nodeEvent(13, "\u{1F4A1}", 1, "succeeded");
  const page = snapshot({ cursor: 12, nodeRuns: [first.record, second.record] });

  expect(applyToSnapshot(page, update).nodeRuns).toEqual([first.record, update.record]);
});

test("one transaction publishes one snapshot and refreshes only the affected readers", () => {
  const client = new QueryClient();
  const backend = stubBackend({});
  const update = nodeEvent(12, 0, 1, "running");
  const key = executionKeyString(update.record.key);
  const exact = executionQuery(backend, run.id, key);
  const other = executionQuery(backend, run.id, `${key}-other`);

  const item = executionPageQuery(backend, run.id, {
    nodeId: update.record.key.nodeId,
    scope: "[]",
    limit: 1,
  });

  const otherItem = executionPageQuery(backend, run.id, {
    nodeId: "2:elsewhere",
    scope: "[]",
    limit: 1,
  });

  const paused = logPageQuery(backend, { limit: 10 }, false);
  const older = eventPageQuery(backend, { limit: 10, before: 7 }, false);
  const transaction = eventPageQuery(backend, { limit: 10, txn: "previous" }, true);
  const errors = logPageQuery(backend, { limit: 10, level: "error" }, true);

  for (const { queryKey, meta } of [
    exact,
    other,
    item,
    otherItem,
    paused,
    older,
    transaction,
    errors,
  ]) {
    new QueryObserver(client, { queryKey, meta, enabled: false });
  }

  client.setQueryData(keys.run(run.id), snapshot());
  const writes: number[] = [];
  const observer = new QueryObserver(client, runQuery(backend, run.id));

  const unsubscribe = observer.subscribe(({ data }) => {
    if (data) {
      writes.push(data.cursor);
    }
  });

  const batch = [logEvent(11, 1), update, logEvent(13, 2)];
  applyBatch(client, batch);
  applyBatch(client, [...batch, runEvent(14, { ...running, id: "run-2" })]);
  expect(writes).toEqual([13]);
  expect(client.getQueryState(exact.queryKey)?.isInvalidated).toBe(true);
  expect(client.getQueryState(item.queryKey)?.isInvalidated).toBe(true);

  // An unrelated transaction can prune the previously visible one.
  expect(client.getQueryState(transaction.queryKey)?.isInvalidated).toBe(true);

  for (const { queryKey } of [other, otherItem, paused, older, errors]) {
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false);
  }

  unsubscribe();
  client.clear();
});

test("native wait hooks preserve run expiry and resolving them clears waitingOn", () => {
  const nativeWaiting: RunView = {
    ...run,
    status: "suspended",
    wakeAt: "2026-10-17T11:00:00.000Z",
    waitingOn: {
      hook: "approve",
      token: "tok",
      seq: 1,
      since: AT,
      expiresAt: "2026-10-17T11:00:00.000Z",
    },
  };

  const waiting = applyToSnapshot(snapshot({ run: nativeWaiting }), hookEvent(11, "created"));

  const parallel = event(12, {
    entity: "hook",
    kind: "created",
    runId: run.id,
    record: { ...hook, seq: 2, token: "other" },
  });

  expect(applyToSnapshot(waiting, parallel).run.waitingOn).toEqual(nativeWaiting.waitingOn);

  const resolved = applyToSnapshot(waiting, hookEvent(13, "resolved"));

  expect(resolved.run.waitingOn).toBeNull();
  expect(resolved.hooks).toHaveLength(1);
  expect(resolved.hooks[0]?.resolvedAt).toBe(AT);
});

test("after a cursor reset, a later success cannot hide missed executions on an inactive run", async () => {
  const client = new QueryClient();
  const controller = new AbortController();
  client.setQueryData(keys.run(run.id), snapshot());
  client.setQueryData(keys.loopies, []);

  const recovered = snapshot({
    epoch: "e2",
    cursor: 41,
    run: { ...running, status: "succeeded", output: null },
    nodeRuns: [nodeEvent(40, 1, 1, "succeeded").record],
    hasUncertainExecutions: true,
  });

  const subscriptions: Pick<EventSubscription, "after" | "epoch">[] = [];
  const states: StreamState[] = [];

  await followSession({
    initial: { cursor: 10, epoch: "e1" },
    client,
    signal: controller.signal,
    onState: (state) => {
      states.push(state);

      if (state === "live") {
        controller.abort();
      }
    },
    backend: stubBackend(
      { cursor: async () => ({ cursor: 40, epoch: "e2" }) },
      async ({ after, epoch, onState, onBatch }) => {
        subscriptions.push({ after, epoch });

        if (subscriptions.length === 1) {
          return "reset";
        }

        onBatch([runEvent(41, recovered.run)]);
        applyRunView(client, recovered.run);
        onState("live");

        return "aborted";
      },
    ),
  });

  const options = runQuery(stubBackend({ run: async () => recovered }), run.id);
  expect(await client.fetchQuery(options)).toEqual(recovered);
  expect(client.getQueryState(keys.loopies)?.isInvalidated).toBe(true);
  expect(subscriptions).toEqual([
    { after: 10, epoch: "e1" },
    { after: 40, epoch: "e2" },
  ]);
  expect(states).toEqual(["reconnecting", "live"]);
  client.clear();
});

test.each([0, 250])(
  "reopening a run after %i ms recovers its missed completion once",
  async (delay) => {
    jest.useFakeTimers();
    const client = new QueryClient();
    const initial = Promise.withResolvers<RunSnapshotView>();
    const node = nodeEvent(11, 0, 1, "succeeded");

    const finished = snapshot({
      cursor: 12,
      nodeRuns: [node.record],
      run: { ...running, status: "succeeded", output: null },
    });

    let reads = 0;
    const backend = stubBackend({ run: async () => (++reads === 1 ? initial.promise : finished) });
    const options = runQuery(backend, run.id);
    const observer = new QueryObserver(client, options);
    const leave = observer.subscribe(() => undefined);

    try {
      applyBatch(client, [node, runEvent(12, finished.run)]);
      initial.resolve(snapshot({ run: running }));
      await observer.getCurrentQuery().promise;
      leave();
      jest.advanceTimersByTime(delay);
      expect(reads).toBe(1);

      const reopened = new QueryObserver(client, options);
      const stop = reopened.subscribe(() => undefined);
      await reopened.getCurrentQuery().promise;
      jest.advanceTimersByTime(250);
      expect(reopened.getCurrentResult().data).toEqual(finished);
      expect(reads).toBe(2);
      stop();
    } finally {
      resetStream(client);
      client.clear();
      jest.useRealTimers();
    }
  },
);

test("abort during reset cursor fetch cancels the request and settles followSession", async () => {
  const client = new QueryClient();
  client.setQueryData(keys.run(run.id), snapshot());
  const controller = new AbortController();
  let pending = false;
  let subscriptions = 0;

  await followSession({
    initial: { cursor: 10, epoch: "e1" },
    client,
    signal: controller.signal,
    onState: () => undefined,
    backend: stubBackend(
      {
        cursor: (...[, signal]) => {
          if (signal === undefined) {
            throw new Error("followSession passes its signal to the cursor request.");
          }

          const { promise, reject } = Promise.withResolvers<{ cursor: number; epoch: string }>();

          pending = true;
          signal.addEventListener(
            "abort",
            () => {
              pending = false;
              reject(new Error("cancelled"));
            },
            { once: true },
          );
          queueMicrotask(() => controller.abort());

          return promise;
        },
      },
      async () => {
        subscriptions++;

        return "reset";
      },
    ),
  });

  expect(pending).toBe(false);
  expect(subscriptions).toBe(1);
  expect(client.getQueryState(keys.run(run.id))?.fetchStatus).toBe("idle");
});

test("expiry updates the first page of hook history even when a run opened more waits", () => {
  let current = snapshot();

  const hooks = Array.from(Array(PAGE_LIMIT + 1).keys(), (index) => ({
    ...hook,
    token: `token-${index}`,
    seq: index + 1,
  }));

  const expired = hooks.map((record) => ({ ...record, expiredAt: AT }));

  for (const record of [...hooks, ...expired]) {
    current = applyToSnapshot(
      current,
      event(current.cursor + 1, {
        entity: "hook",
        kind: "expiredAt" in record ? "expired" : "created",
        runId: run.id,
        record,
      }),
    );
  }

  expect(current.hooks).toEqual(expired.slice(0, PAGE_LIMIT));
  expect(current.hooksTruncated).toBe(true);
});

test("stream overflow keeps the execution keyset boundary and preview metadata bounded", () => {
  let current = snapshot();
  const keysWritten: string[] = [];

  for (let index = 0; index < PAGE_LIMIT + 2; index++) {
    const update = nodeEvent(11 + index, index === PAGE_LIMIT + 1 ? "z" : index, 1, "succeeded");
    keysWritten.push(executionKeyString(update.record.key));
    current = applyToSnapshot(current, { ...update, truncatedOutputBytes: 20_002 });
  }

  expect(current.cursor).toBe(12 + PAGE_LIMIT);

  const firstPage = keysWritten.sort().slice(0, PAGE_LIMIT);

  expect(current.nodeRuns.map((node) => executionKeyString(node.key))).toEqual(firstPage);
  expect(current.nodeRunsNext).toBe(firstPage.at(-1) ?? null);
  expect(current.truncatedOutputs).toEqual(
    Object.fromEntries(firstPage.map((key) => [key, 20_002])),
  );
  expect(current.nodeRuns[0]).toMatchObject({ status: "succeeded", output: null });
});

test("scoped node bursts refetch active scope counts once and never the run snapshot", () => {
  jest.useFakeTimers();
  const client = new QueryClient();
  const activeKey = keys.scopes(run.id, "[]");
  const inactiveScope = '[{"nodeId":"0:map","index":0}]';
  const inactiveKey = keys.scopes(run.id, inactiveScope);
  let fetches = 0;
  let snapshotFetches = 0;

  const backend = stubBackend({
    run: async () => {
      snapshotFetches++;

      return snapshot();
    },
    scopes: async () => {
      fetches++;

      return [];
    },
  });

  // Observers build each query with its real options, so the stream sees their refresh meta.
  new QueryObserver(client, { ...scopesQuery(backend, run.id, inactiveScope), enabled: false });
  const runObserver = new QueryObserver(client, runQuery(backend, run.id));

  const observer = new QueryObserver(client, {
    ...scopesQuery(backend, run.id, "[]"),
    staleTime: Number.POSITIVE_INFINITY,
  });

  client.setQueryData(activeKey, []);
  client.setQueryData(inactiveKey, []);
  client.setQueryData(keys.run(run.id), snapshot());

  const unsubscribe = observer.subscribe(() => undefined);
  const unsubscribeRun = runObserver.subscribe(() => undefined);

  try {
    const root = nodeEvent(11, 0, 1, "running");

    const scoped: ServerEvent = {
      ...root,
      record: decodeBoundary(nodeRunSchema)({
        ...root.record,
        key: { ...root.record.key, scope: [{ nodeId: "0:map", index: 0 }] },
      }),
    };

    applyBatch(client, [scoped]);
    expect(client.getQueryState(inactiveKey)?.isInvalidated).toBe(false);

    const nested = decodeBoundary(nodeRunSchema)({
      ...scoped.record,
      key: {
        ...scoped.record.key,
        scope: [...scoped.record.key.scope, { nodeId: "1:map", index: 2 }],
      },
    });

    applyBatch(client, [{ ...scoped, sequence: 12, record: nested }]);
    expect(fetches).toBe(0);
    expect(client.getQueryState(activeKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(inactiveKey)?.isInvalidated).toBe(true);
    expect(client.getQueryData<RunSnapshotView>(keys.run(run.id))?.nodeRuns).toEqual([]);
    expect(client.getQueryData<RunSnapshotView>(keys.run(run.id))?.cursor).toBe(12);
    expect(client.getQueryState(keys.run(run.id))?.isInvalidated).toBe(false);
    // One fetch: the active list refetches once for both events; the inactive one waits.
    jest.advanceTimersByTime(250);
    expect(fetches).toBe(1);
    expect(snapshotFetches).toBe(0);
  } finally {
    unsubscribeRun();
    unsubscribe();
    client.clear();
    jest.useRealTimers();
  }
});
