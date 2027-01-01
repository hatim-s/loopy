import type { RunPage, RunSnapshotView, RunsQuery, RunView, ServerEvent } from "@loopy/contract";
import type { QueryClient } from "@tanstack/react-query";
import { keys } from "../src/lib/keys";

type EventDraft = ServerEvent extends infer E
  ? E extends ServerEvent
    ? Omit<E, "sequence" | "at" | "txn">
    : never
  : never;

export const AT = "2026-10-17T10:00:00.000Z";

export const run: RunView = {
  id: "run-1",
  slug: "triage",
  revision: "a".repeat(64),
  workspace: "/work",
  input: null,
  createdAt: AT,
  updatedAt: AT,
  owner: null,
  ownerStale: false,
  waitingOn: null,
  status: "queued",
};

export function page(runs: RunView[]): RunPage {
  return { runs, next: null };
}

/** A cached run list, as the run pages write it: the filters plus the page size. */
export function list(filters: Omit<RunsQuery, "limit"> = {}) {
  return keys.runPage({ ...filters, limit: 25 });
}

export function rows(client: QueryClient, key: ReturnType<typeof list>): RunView[] | undefined {
  return client.getQueryData<RunPage>(key)?.runs;
}

export function snapshot(overrides: Partial<RunSnapshotView> = {}): RunSnapshotView {
  return {
    run,
    nodeRuns: [],
    nodeRunsNext: null,
    hasUncertainExecutions: false,
    truncatedOutputs: {},
    hooks: [],
    hooksTruncated: false,
    cursor: 10,
    epoch: "e1",
    ...overrides,
  };
}

export function event(sequence: number, body: EventDraft): ServerEvent {
  return {
    ...body,
    sequence,
    at: body.entity === "run" ? body.record.updatedAt : AT,
    txn: `t${sequence}`,
  };
}

export function runEvent(
  sequence: number,
  record: RunView,
  kind: Extract<ServerEvent, { entity: "run" }>["kind"] = "claimed",
) {
  return event(sequence, { entity: "run", kind, runId: record.id, record });
}

export const hook = { token: "tok", runId: run.id, seq: 1, name: "approve", createdAt: AT };

export function hookEvent(sequence: number, kind: "created" | "resolved") {
  const record = kind === "resolved" ? { ...hook, resolvedAt: AT, payload: true } : hook;

  return event(sequence, { entity: "hook", kind, runId: run.id, record });
}

export const running: RunView = {
  ...run,
  status: "running",
  updatedAt: "2026-10-17T10:00:01.000Z",
};

export function logEvent(sequence: number, seq: number) {
  return event(sequence, {
    entity: "log",
    kind: "written",
    runId: "run-1",
    record: {
      runId: "run-1",
      seq,
      position: { kind: "node", executionKey: "run-1/node", attempt: 1, index: seq },
      level: "info",
      message: `log ${seq}`,
      at: AT,
    },
  });
}
