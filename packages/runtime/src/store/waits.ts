import {
  checkOutSchema,
  executionKeyString,
  type HookRecord,
  isPendingWait,
  type Json,
  type NodeRun,
  outSchemaMessage,
  type RunRecord,
  type StoreEffect,
  type WaitRecord,
  type WaitResolution,
} from "@loopy/core";
import { Struct } from "effect";
import type { SqlContext, SqlWrite } from "./context";
import { emit } from "./events";
import { readNode, writeNodeRun } from "./nodes";
import { StoreInvariantError } from "./operation";
import { decodeWait, rowToRun } from "./rows";
import { markWoken, readRun } from "./runs";
import { utc } from "./timestamps";

function publicHook(wait: WaitRecord): HookRecord {
  return Struct.omit(wait, ["executionKey", "schema"]);
}

function registerWait(
  effect: Extract<StoreEffect, { kind: "register_wait" }>,
  node: NodeRun | undefined,
  write: SqlWrite,
  key: string,
): WaitRecord | undefined {
  if (!node || node.status !== "waiting") {
    throw new StoreInvariantError("Register a wait only after persisting its waiting node.");
  }

  if (nodeWait(write, node.key.runId, key)) {
    return undefined;
  }

  const last = write.db
    .query<{ record: string }, [string]>(
      "SELECT record FROM waits WHERE run_id=? ORDER BY rowid DESC LIMIT 1",
    )
    .get(node.key.runId);

  return {
    token: crypto.randomUUID(),
    executionKey: node.key,
    schema: effect.payload,
    runId: node.key.runId,
    seq: last ? decodeWait(last.record).seq + 1 : 1,
    name: effect.name,
    createdAt: utc(effect.at),
  };
}

function checkSignal({
  wait,
  node,
  run,
  payload,
  at,
}: {
  wait: WaitRecord | undefined;
  node: NodeRun | undefined;
  run: RunRecord | undefined;
  payload: Json;
  at: string;
}): Extract<WaitResolution, { kind: "rejected" }> | null {
  if (!wait || !run || !isPendingWait({ wait, node, run, at })) {
    return {
      kind: "rejected",
      code: "unknown_hook",
      message: "The hook is unknown or no longer pending.",
    };
  }

  const issue = checkOutSchema(payload, wait.schema);

  return issue === null
    ? null
    : { kind: "rejected", code: "bad_request", message: outSchemaMessage("Wait payload", issue) };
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

function readWait(ctx: SqlContext, token: string): WaitRecord | undefined {
  const row = ctx.db
    .query<{ record: string }, [string]>("SELECT record FROM waits WHERE token=?")
    .get(token);

  return row ? decodeWait(row.record) : undefined;
}

function writeWait(write: SqlWrite, wait: WaitRecord): void {
  write.db.query("UPDATE waits SET record=? WHERE token=?").run(JSON.stringify(wait), wait.token);
}

function expireWait(write: SqlWrite, wait: WaitRecord, at: string): void {
  if (wait.resolvedAt || wait.expiredAt) {
    return;
  }

  const record = { ...wait, expiredAt: utc(at) };
  writeWait(write, record);
  emit(write, { entity: "hook", kind: "expired", runId: wait.runId, record: publicHook(record) });
}

export function expireWaits(write: SqlWrite, runId: string, at: string): void {
  for (const wait of readWaits(write, runId)) {
    expireWait(write, wait, at);
  }
}

function nodeWait(ctx: SqlContext, runId: string, key: string): WaitRecord | undefined {
  const row = ctx.db
    .query<{ record: string }, [string, string]>(
      "SELECT record FROM waits WHERE run_id=? AND execution_key=?",
    )
    .get(runId, key);

  return row ? decodeWait(row.record) : undefined;
}

export function expireNodeWait(write: SqlWrite, node: NodeRun): void {
  const wait = nodeWait(write, node.key.runId, executionKeyString(node.key));

  if (wait) {
    expireWait(write, wait, "endedAt" in node ? node.endedAt : write.at);
  }
}

export function insertWait(
  write: SqlWrite,
  runId: string,
  effect: Extract<StoreEffect, { kind: "register_wait" }>,
): void {
  const key = executionKeyString(effect.executionKey);
  const wait = registerWait(effect, readNode(write, runId, key), write, key);

  if (wait) {
    write.db
      .query("INSERT INTO waits VALUES (?,?,?,?)")
      .run(wait.token, runId, key, JSON.stringify(wait));
    emit(write, { entity: "hook", kind: "created", runId, record: publicHook(wait) });
  }
}

export function resolveWait(
  write: SqlWrite,
  { token, payload, at }: { token: string; payload: Json; at: string },
): WaitResolution {
  const wait = readWait(write, token);
  const node = wait && readNode(write, wait.runId, executionKeyString(wait.executionKey));
  const row = wait && readRun(write, wait.runId);
  const rejected = checkSignal({ wait, node, run: row ? rowToRun(row) : undefined, payload, at });

  if (rejected) {
    return rejected;
  }

  if (!wait || !node) {
    throw new StoreInvariantError("Validated wait disappeared.");
  }

  const resolved = { ...wait, payload, resolvedAt: utc(at) };
  writeWait(write, resolved);
  emit(write, {
    entity: "hook",
    kind: "resolved",
    runId: wait.runId,
    record: publicHook(resolved),
  });
  writeNodeRun(write, wait.runId, {
    key: node.key,
    attempt: node.attempt,
    maxAttempts: node.maxAttempts,
    startedAt: node.startedAt,
    receipt: node.receipt,
    status: "succeeded",
    output: payload,
    endedAt: utc(at),
  });
  markWoken(write, wait.runId, at);

  return { kind: "resolved", runId: wait.runId };
}
