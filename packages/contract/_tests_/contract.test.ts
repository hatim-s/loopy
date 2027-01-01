import { expect, test } from "bun:test";
import type * as core from "@loopy/core";
import { approveDemoGraph } from "../../core/_tests_/fixtures/graphs";
import { newRun } from "../../core/_tests_/fixtures/run";
import * as contract from "../src";

const now = newRun().createdAt;

function view(run: core.RunRecord, hook?: contract.PendingHook, ownerStale = false) {
  return contract.runView({ run, hook, ownerStale });
}

const hook: contract.PendingHook = {
  token: "hook",
  runId: "run",
  seq: 2,
  name: "approve",
  createdAt: now,
  expiresAt: null,
};

test("views strip fencing tokens and report staleness only for an owned run", () => {
  const run: core.RunRecord = {
    ...newRun(),
    status: "running",
    owner: { token: "secret", pid: 1, host: "host", heartbeatAt: now },
  };

  const derived = view(run);
  expect(derived.owner).toEqual({ pid: 1, host: "host", heartbeatAt: now });
  expect(derived.owner).not.toHaveProperty("token");
  const decodeRun = contract.decodeBoundary(contract.runViewSchema);
  expect(() => decodeRun({ ...derived, owner: run.owner })).toThrow();
  expect(() => decodeRun({ ...derived, token: "private" })).toThrow();
  expect(derived.ownerStale).toBe(false);
  expect(view(run, undefined, true).ownerStale).toBe(true);
  expect(view(newRun(), undefined, true)).toMatchObject({ owner: null, ownerStale: false });
});

test("waitingOn names the run's pending hook and is null without one", () => {
  const run = { ...newRun(), status: "suspended", wakeAt: null } satisfies core.RunRecord;

  expect(view(run, hook).waitingOn).toEqual({
    hook: "approve",
    token: "hook",
    seq: 2,
    expiresAt: null,
    since: hook.createdAt,
  });
  expect(view(run).waitingOn).toBeNull();
});

test("loopy views carry the store counts, newest run and persisted schedule", () => {
  const saved = {
    slug: "test",
    workspace: "/workspace",
    scope: "project",
    input: { value: "number" },
    mode: "sandbox",
    description: null,
    schedule: null,
  } satisfies Parameters<typeof contract.loopyView>[0];

  const newer = view({
    ...newRun(),
    id: "new",
    status: "succeeded",
    output: null,
    createdAt: "2026-10-17T00:00:00.000Z",
  });

  const schedule: core.Schedule = {
    version: 1,
    workspace: "/workspace",
    slug: "test",
    cron: "* * * * *",
    tz: "UTC",
    enabled: true,
    input: null,
    nextFireAt: now,
  };

  const counts = { ...contract.emptyRunCounts(), succeeded: 1 };
  const result = contract.loopyView(saved, schedule, { counts, latest: [newer] });

  expect(result.lastRun).toEqual(newer);
  expect(result.counts).toEqual(counts);
  expect(JSON.stringify(result)).not.toMatch(/"(?:bundleHash|token|source|secrets)"\s*:/);
  expect(result.schedule).toEqual({
    state: "saved",
    cron: schedule.cron,
    tz: "UTC",
    enabled: true,
    nextFireAt: now,
  });
  expect(contract.decodeBoundary(contract.loopyViewSchema)(result)).toEqual(result);
  const declared = { ...saved, schedule: { cron: "0 * * * *", tz: "UTC" } };
  expect(contract.loopyView(declared, null, { counts, latest: [] }).schedule).toEqual({
    state: "declared",
    ...declared.schedule,
  });
  expect(contract.loopyView(declared, schedule, { counts, latest: [] }).schedule).toEqual(
    result.schedule,
  );
  const empty = { counts: contract.emptyRunCounts(), latest: [] };
  expect(contract.loopyView(saved, null, empty)).toMatchObject({
    workspace: "/workspace",
    lastRun: null,
    schedule: null,
    counts: { queued: 0, succeeded: 0 },
  });
  expect(contract.decodeBoundary(contract.scheduleSchema)(schedule)).toEqual(schedule);
});

test("route patterns are unique and every parameter has a schema", () => {
  const routes = Object.values(contract.routes);
  expect(new Set(routes.map((route) => `${route.method} ${route.path}`)).size).toBe(routes.length);

  for (const route of routes) {
    const names = [...route.path.matchAll(/:([a-z]+)/g)].map((match) => match[0].slice(1));
    const fields = "fields" in route.params ? Object.keys(route.params.fields) : [];
    expect(fields.sort()).toEqual(names.sort());

    const decode = contract.decodeBoundary(route.params);
    const params = Object.fromEntries(names.map((name) => [name, "1"]));
    expect(() => decode(params)).not.toThrow();

    if (names.length > 0) {
      expect(() => decode({})).toThrow();
    }
  }
});

test("run snapshots reject incomplete paging and keep owner tokens private", () => {
  const run = view({
    ...newRun(),
    owner: { token: "private", pid: 1, host: "host", heartbeatAt: now },
  });

  const snapshot: contract.RunSnapshotView = {
    nodeRuns: [],
    nodeRunsNext: null,
    hasUncertainExecutions: false,
    truncatedOutputs: {},
    run,
    hooks: [],
    hooksTruncated: false,
    cursor: 0,
    epoch: "epoch",
  };

  expect(contract.decodeBoundary(contract.runSnapshotViewSchema)(snapshot)).toEqual(snapshot);

  expect(JSON.stringify(snapshot)).not.toContain('"token"');

  // Every producer pages the root nodes and hooks, so a snapshot without those markers is malformed.
  const unpaged: Partial<contract.RunSnapshotView> = { ...snapshot };
  delete unpaged.nodeRunsNext;
  expect(() => contract.decodeBoundary(contract.runSnapshotViewSchema)(unpaged)).toThrow();
});

test("run cursors preserve timestamp ties and reject timestamp-only paging", () => {
  const position = { createdAt: "2026-10-17T00:00:00.000Z", id: "run-b" };
  const cursor = contract.encodeRunCursor(position);
  expect(contract.decodeRunCursor(cursor)).toEqual(position);
  const decode = contract.decodeBoundary(contract.routes.runs.query);
  expect(decode({ before: cursor })).toEqual({ before: cursor, limit: 50 });

  for (const before of [position.createdAt, `${cursor}|extra`]) {
    expect(() => decode({ before })).toThrow();
  }
});

test("schedule bodies reject mistyped and unknown fields", () => {
  expect(contract.decodeBoundary(contract.putScheduleBodySchema)({})).toEqual({});

  for (const body of [
    { cron: 1 },
    { tz: null },
    { input: undefined, enabled: "false" },
    { typo: true },
  ]) {
    expect(() => contract.decodeBoundary(contract.putScheduleBodySchema)(body)).toThrow();
  }

  expect(() => contract.decodeBoundary(contract.scheduleEnabledBodySchema)({})).toThrow();
  expect(contract.decodeBoundary(contract.scheduleEnabledBodySchema)({ enabled: false })).toEqual({
    enabled: false,
  });
});

test("cursor route rejects invalid cursors and extra response fields", () => {
  const decode = contract.decodeBoundary(contract.routes.cursor.response);
  const initial = { cursor: 0, epoch: "epoch" };
  expect(decode(initial)).toEqual(initial);

  for (const value of [
    { cursor: -1, epoch: "epoch" },
    { cursor: 0.5, epoch: "epoch" },
    { cursor: "0", epoch: "epoch" },
    { cursor: 0 },
    { cursor: 0, epoch: "epoch", extra: true },
  ]) {
    expect(() => decode(value)).toThrow();
  }
});

test("schedule validation errors cross the contract with default messages", () => {
  for (const code of ["invalid_cron", "invalid_timezone"] satisfies contract.ErrorCode[]) {
    const error = {
      code,
      message: contract.DEFAULT_ERROR_MESSAGES[code],
    };

    expect(contract.decodeBoundary(contract.errorBodySchema)({ error })).toEqual({ error });
    expect(error.message.length).toBeGreaterThan(0);
  }
});

test("graph wire views reject paths and hashes, including command parser hashes", () => {
  const wire = contract.graphView(approveDemoGraph);
  const decode = contract.decodeBoundary(contract.graphViewSchema);
  expect(decode(wire)).toEqual(wire);
  expect(() => decode(approveDemoGraph)).toThrow();

  const nodes = wire.nodes.map((node) =>
    node.kind === "command" ? { ...node, parse: { bundleHash: "secret" } } : node,
  );

  expect(() => decode({ ...wire, nodes })).toThrow();
});

test("schedule events reach the wire as schedule views with a null last fire key", () => {
  const event: core.RuntimeEvent = {
    entity: "schedule",
    kind: "saved",
    runId: null,
    sequence: 1,
    txn: "t1",
    at: now,
    record: {
      workspace: "/work",
      slug: "triage",
      cron: "*/5 * * * *",
      tz: "UTC",
      input: {},
      enabled: true,
      nextFireAt: now,
      version: 1,
      failure: null,
    },
  };

  const wire = contract.serverEvent(event, () => {
    throw new Error("Schedule events carry no run.");
  });

  expect(wire).toEqual({ ...event, record: { ...event.record, lastFireKey: null } });
  expect(contract.decodeBoundary(contract.serverEventSchema)(wire)).toEqual(wire);
  expect(() => contract.decodeBoundary(contract.serverEventSchema)(event)).toThrow();
  // Only node events carry an output, so only they can report one truncated.
  expect(() =>
    contract.decodeBoundary(contract.serverEventSchema)({ ...wire, truncatedOutputBytes: 1 }),
  ).toThrow();
});
