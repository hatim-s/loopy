import { expect, test } from "bun:test";
import { executionKeyString, type ScheduleView } from "@loopy/contract";
import { QueryClient } from "@tanstack/react-query";
import { Effect } from "effect";
import { serveHttp } from "../../../packages/runtime/_tests_/fixtures/http-server";
import { onCleanup, runScoped } from "../../../packages/runtime/_tests_/fixtures/test-scope";
import { localHttpBackend } from "../src/backend/local-http";
import { graphDefinition, graphForRun } from "../src/lib/graph";
import { keys } from "../src/lib/keys";
import { toggleSchedule } from "../src/lib/mutations";
import { loopiesQuery } from "../src/lib/queries";
import { pageExecution } from "../src/lib/run-focus";
import { runMarks } from "../src/lib/run-marks";
import { applyScheduleView, removeScheduleView } from "../src/lib/stream/schedules";
import { reviewDataFixture } from "./review-data-fixture";

async function fixture() {
  const f = await runScoped(reviewDataFixture());

  const { origin, token } = serveHttp({ service: f.service, store: f.store, cwd: f.workspaceA });

  return { ...f, backend: localHttpBackend({ baseUrl: origin, token }) };
}

test("201 root and 51 item executions remain unknown outside bounded pages and reconcile on selection", async () => {
  const { backend, runId, itemScope, records } = await fixture();
  const snapshot = await backend.call("run", { params: { id: runId } }, AbortSignal.timeout(1000));
  const graph = (await backend.call("runGraph", { params: { id: runId } })).graph;

  const itemPage = await backend.call("executions", {
    params: { id: runId },
    query: { scope: JSON.stringify(itemScope), limit: 50 },
  });

  expect(records.filter((record) => record.key.scope.length === 0)).toHaveLength(201);
  expect(records.filter((record) => record.key.scope.length > 0)).toHaveLength(51);
  expect(snapshot.nodeRuns).toHaveLength(200);
  expect(snapshot.nodeRunsNext).not.toBeNull();
  expect(itemPage.items).toHaveLength(50);
  expect(itemPage.next).not.toBeNull();

  const nodeRuns = [...snapshot.nodeRuns, ...itemPage.items];
  const loaded = new Set(nodeRuns.map((node) => executionKeyString(node.key)));
  const missing = records.filter((node) => !loaded.has(executionKeyString(node.key)));
  expect(missing).toHaveLength(2);

  const coverage = [
    { scope: [], complete: false },
    { scope: itemScope, complete: false },
  ];

  const definition = graphDefinition(graph);
  const model = graphForRun(definition, { status: snapshot.run.status, nodeRuns, coverage });

  const marks = runMarks({
    model,
    itemOpen: true,
    scopes: [],
    now: Date.now(),
  });

  expect(model.historyIncomplete).toBe(true);

  for (const record of missing) {
    expect(model.nodes.find((node) => node.id === record.key.nodeId)?.state).toEqual({
      kind: "idle",
      reason: "not_loaded",
    });
    expect(marks.get(record.key.nodeId)).toMatchObject({
      status: null,
      skipped: false,
      note: "not loaded",
    });

    const page = record.key.scope.length
      ? itemPage
      : {
          items: snapshot.nodeRuns,
          next: snapshot.nodeRunsNext,
          truncatedOutputs: snapshot.truncatedOutputs,
        };

    expect(pageExecution(page, record.key.nodeId)).toBeUndefined();

    const detail = await backend.call("executions", {
      params: { id: runId },
      query: { scope: JSON.stringify(record.key.scope), nodeId: record.key.nodeId, limit: 1 },
    });

    expect(pageExecution(detail, record.key.nodeId)?.execution).toEqual(record);
    expect(pageExecution(detail, "not-present")).toBeNull();

    const selected = graphForRun(definition, {
      status: snapshot.run.status,
      nodeRuns,
      coverage,
      selectedExecutions: detail.items,
    });

    const selectedNode = selected.nodes.find((node) => node.id === record.key.nodeId);
    expect(selectedNode?.state).toMatchObject({ kind: "ran", status: "succeeded" });
    expect(selectedNode?.executions).toEqual([record]);
    expect(selected.nodes.flatMap((node) => node.executions)).toHaveLength(251);
    expect(
      runMarks({
        model: selected,
        itemOpen: true,
        scopes: [],
        now: Date.now(),
      }).get(record.key.nodeId),
    ).toMatchObject({ status: "succeeded", skipped: false });
  }

  const nextItemPage = await backend.call("executions", {
    params: { id: runId },
    query: {
      scope: JSON.stringify(itemScope),
      limit: 50,
      after: itemPage.next ?? undefined,
    },
  });

  expect(nextItemPage.items).toHaveLength(1);
  expect(nextItemPage.next).toBeNull();

  const finalPageOnly = graphForRun(definition, {
    status: snapshot.run.status,
    nodeRuns: nextItemPage.items,
    coverage: [{ scope: itemScope, complete: false }],
  });

  expect(
    finalPageOnly.nodes.find((node) => node.id === itemPage.items[0]?.key.nodeId)?.state,
  ).toEqual({
    kind: "idle",
    reason: "not_loaded",
  });

  const logged = records[0];

  if (!logged) {
    throw new Error("Fixture requires a logged execution.");
  }

  const logsQuery = { runId, executionKey: executionKeyString(logged.key), limit: 50 };
  const firstLogs = await backend.call("globalLogs", { query: logsQuery });

  const olderLogs = await backend.call("globalLogs", {
    query: { ...logsQuery, before: firstLogs.next ?? undefined },
  });

  expect(firstLogs.items).toHaveLength(50);
  expect(firstLogs.hasMore).toBe(true);
  expect(olderLogs.items).toHaveLength(25);
  expect(olderLogs.hasMore).toBe(false);
  expect(new Set([...firstLogs.items, ...olderLogs.items].map((log) => log.id)).size).toBe(75);

  const search = await backend.call("globalLogs", {
    query: { runId, text: "DIAGNOSTIC_END", limit: 50 },
  });

  const preview = search.items[0];

  if (!preview) {
    throw new Error("Fixture requires a search hit beyond its message preview.");
  }

  expect(preview.message).toHaveLength(1024);
  expect(preview.dataBytes).toBe(0);

  const detail = await backend.call("log", { params: { id: preview.id } });

  expect(detail.log.message).toEndWith("DIAGNOSTIC_END");
  expect(detail.log).not.toHaveProperty("data");
});

test("schedule edits in project B invalidate the overview and B's loopies but keep A's cached schedule", async () => {
  const { backend, service, workspaceA, workspaceB } = await fixture();
  const body = { cron: "@daily", tz: "UTC", input: { items: ["item"] }, enabled: true };
  const inB = { params: { slug: "review-data" }, query: { workspace: workspaceB } };
  const b = await backend.call("putSchedule", { ...inB, body });

  const a = await Effect.runPromise(
    service.putSchedule("review-data", { ...body, enabled: false }, workspaceA),
  );

  const client = new QueryClient();
  onCleanup(() => client.clear());
  client.setQueryData(keys.schedules(workspaceA), [a]);
  client.setQueryData(keys.schedules(workspaceB), [b]);
  await client.fetchQuery(loopiesQuery(backend, workspaceB));

  const expectBInvalidated = () => {
    expect(client.getQueryState(keys.scheduleOverview)?.isInvalidated).toBe(true);
    expect(client.getQueryState(keys.workspaceLoopies(workspaceB))?.isInvalidated).toBe(true);
    expect(client.getQueryData<ScheduleView[]>(keys.schedules(workspaceA))).toEqual([a]);
  };

  client.setQueryData(keys.scheduleOverview, await backend.call("scheduleOverview", {}));
  applyScheduleView(
    client,
    await backend.call("putSchedule", { ...inB, body: { ...body, cron: "@hourly" } }),
  );
  expectBInvalidated();

  client.setQueryData(keys.scheduleOverview, await backend.call("scheduleOverview", {}));

  const toggled = await toggleSchedule(
    client,
    { slug: b.slug, workspace: workspaceB, enabled: false },
    () => backend.call("setScheduleEnabled", { ...inB, body: { enabled: false } }),
  );

  applyScheduleView(client, toggled);
  expect(client.getQueryData<ScheduleView[]>(keys.schedules(workspaceB))).toEqual([toggled]);
  expectBInvalidated();

  client.setQueryData(keys.scheduleOverview, await backend.call("scheduleOverview", {}));
  await backend.call("deleteSchedule", inB);
  removeScheduleView(client, { slug: b.slug, workspace: workspaceB });
  expect(client.getQueryData<ScheduleView[]>(keys.schedules(workspaceB))).toEqual([]);
  expectBInvalidated();

  const definitions = await client.fetchQuery(loopiesQuery(backend, workspaceB));

  const unscheduled = definitions.filter(
    (row) => row.workspace === workspaceB && row.schedule === null,
  );

  expect(unscheduled.map((row) => row.slug)).toEqual(["review-data"]);
  const definition = unscheduled[0]!;

  const recreated = await backend.call("putSchedule", {
    params: { slug: definition.slug },
    query: { workspace: definition.workspace },
    body,
  });

  expect(recreated.workspace).toBe(workspaceB);
  expect(client.getQueryData<ScheduleView[]>(keys.schedules(workspaceA))).toEqual([a]);
});
