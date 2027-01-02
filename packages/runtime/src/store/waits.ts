import {
  checkOutSchema,
  executionKeyString,
  type HookRecord,
  isPendingWait,
  isString,
  type NamedHookSignal,
  type NodeRunStatus,
  outSchemaMessage,
  type Store,
  type StoreEffect,
  type WaitRecord,
  type WaitResolution,
} from "@loopy/core";
import { Struct } from "effect";
import type { SqlContext, SqlWrite } from "./context";
import type { SqlValue } from "./driver";
import { emit } from "./events";
import { readNode, writeNodeRun } from "./nodes";
import { StoreInvariantError } from "./operation";
import { decodeWait } from "./rows";
import { markWoken, readRunStatus } from "./runs";
import { utc } from "./timestamps";

// A resolved payload can be deeper than SQLite accepts. Check those rows with the stored decoder.
const UNRESOLVED = `CASE WHEN json_valid(w.record) THEN
  json_extract(w.record,'$.resolvedAt') IS NULL AND json_extract(w.record,'$.expiredAt') IS NULL
  ELSE 1 END`;

// Shared with dashboard reads. Match isPendingWait, including the exact timeout boundary.
export const PENDING_WAITS = `waits w
  JOIN node_runs n ON n.run_id=w.run_id AND n.execution_key=w.execution_key
  WHERE w.run_id=r.id AND r.status NOT IN ('succeeded','failed','cancelled') AND n.status='waiting'
  AND ${UNRESOLVED}
  AND (json_extract(n.record,'$.wakeAt') IS NULL OR json_extract(n.record,'$.wakeAt')>?)`;

function publicHook(wait: WaitRecord): HookRecord {
  return Struct.omit(wait, ["executionKey", "schema"]);
}

export function readWaits(ctx: SqlContext, runId: string): WaitRecord[] {
  return ctx.db
    .query<{ record: string }, [string]>("SELECT record FROM waits WHERE run_id=? ORDER BY rowid")
    .all(runId)
    .map((row) => decodeWait(row.record));
}

export function readHooks(ctx: SqlContext, runId: string, limit: number): HookRecord[] {
  return ctx.db
    .query<{ record: string }, [string, number]>(
      "SELECT record FROM waits WHERE run_id=? ORDER BY rowid LIMIT ?",
    )
    .all(runId, limit)
    .map((row) => publicHook(decodeWait(row.record)));
}

function writeWait(write: SqlWrite, wait: WaitRecord, kind: "resolved" | "expired"): void {
  write.db.query("UPDATE waits SET record=? WHERE token=?").run(JSON.stringify(wait), wait.token);
  emit(write, { entity: "hook", kind, runId: wait.runId, record: publicHook(wait) });
}

export function expireWaits(write: SqlWrite, runId: string, at: string, key?: string): void {
  const values = key === undefined ? [runId] : [runId, key];

  const rows = write.db
    .query<{ record: string }, SqlValue[]>(
      `SELECT record FROM waits w WHERE run_id=?${key === undefined ? "" : " AND execution_key=?"}
        AND ${UNRESOLVED} ORDER BY rowid`,
    )
    .all(...values);

  for (const row of rows) {
    const wait = decodeWait(row.record);

    if (wait.resolvedAt === undefined && wait.expiredAt === undefined) {
      writeWait(write, { ...wait, expiredAt: utc(at) }, "expired");
    }
  }
}

export function insertWait(
  write: SqlWrite,
  runId: string,
  effect: Extract<StoreEffect, { kind: "register_wait" }>,
): void {
  const key = executionKeyString(effect.executionKey);

  // Waits stay in insertion order for the life of a run, including after resolution.
  const row = write.db
    .query<{ status: NodeRunStatus; last: number | string | null }, [string, string]>(
      `SELECT status,(SELECT CASE WHEN json_valid(record) THEN json_extract(record,'$.seq') ELSE record END FROM waits
         WHERE run_id=?1 ORDER BY rowid DESC LIMIT 1) AS last
       FROM node_runs WHERE run_id=?1 AND execution_key=?2`,
    )
    .get(runId, key);

  if (row?.status !== "waiting") {
    throw new StoreInvariantError("Register a wait only after persisting its waiting node.");
  }

  const previous = isString(row.last) ? decodeWait(row.last).seq : (row.last ?? 0);

  const wait: WaitRecord = {
    token: crypto.randomUUID(),
    executionKey: effect.executionKey,
    schema: effect.payload,
    runId,
    seq: previous + 1,
    name: effect.name,
    createdAt: utc(effect.at),
  };

  const inserted = write.db
    .query("INSERT INTO waits VALUES (?,?,?,?) ON CONFLICT(run_id,execution_key) DO NOTHING")
    .run(wait.token, runId, key, JSON.stringify(wait));

  if (inserted.changes) {
    emit(write, { entity: "hook", kind: "created", runId, record: publicHook(wait) });
  }
}

export function resolveWait(
  write: SqlWrite,
  options: Parameters<Store["resolveWait"]>[0] | NamedHookSignal,
): WaitResolution {
  const { payload } = options;
  const at = utc(options.at);

  // Resolve the name under the write lock so a second wait cannot appear between lookup and commit.
  const [row, other] =
    "token" in options
      ? write.db
          .query<{ record: string }, [string]>("SELECT record FROM waits WHERE token=?")
          .all(options.token)
      : write.db
          .query<{ record: string }, [string, string, string]>(
            `SELECT w.record FROM runs r, ${PENDING_WAITS}
          AND r.id=? AND CASE WHEN json_valid(w.record) THEN json_extract(w.record,'$.name') END=? LIMIT 2`,
          )
          .all(at, options.runId, options.name);

  if (other) {
    return {
      kind: "rejected",
      code: "bad_request",
      message: "More than one pending wait has this name. Resolve a specific hook token.",
    };
  }

  const wait = row && decodeWait(row.record);
  const node = wait && readNode(write, wait.runId, executionKeyString(wait.executionKey));
  const status = wait && readRunStatus(write, wait.runId);

  if (!wait || !node || !status || !isPendingWait({ wait, node, run: { status }, at })) {
    return {
      kind: "rejected",
      code: "unknown_hook",
      message: "The hook is unknown or no longer pending.",
    };
  }

  const issue = checkOutSchema(payload, wait.schema);

  if (issue !== null) {
    return {
      kind: "rejected",
      code: "bad_request",
      message: outSchemaMessage("Wait payload", issue),
    };
  }

  writeWait(write, { ...wait, payload, resolvedAt: at }, "resolved");
  writeNodeRun(write, wait.runId, {
    key: node.key,
    attempt: node.attempt,
    maxAttempts: node.maxAttempts,
    startedAt: node.startedAt,
    receipt: node.receipt,
    status: "succeeded",
    output: payload,
    endedAt: at,
  });
  markWoken(write, wait.runId, at);

  return { kind: "resolved", runId: wait.runId };
}
