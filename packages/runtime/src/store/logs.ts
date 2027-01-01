import { PAGE_LIMIT } from "@loopy/contract";
import {
  canonicalJson,
  executionKeyString,
  type LogRecord,
  MAX_LOG_BYTES,
  outputBytes,
  type StoreEffect,
  sameExecution,
} from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import { emitLog } from "./events";
import { StoreRejectedError } from "./operation";
import { decodeLog } from "./rows";
import { utc } from "./timestamps";

type LogEffect = Extract<StoreEffect, { kind: "write_log" }>;

function logBytes(log: Pick<LogRecord, "message" | "data">): number {
  return outputBytes({ message: log.message, data: log.data ?? null });
}

function checkLogBytes(previousBytes: number, log: LogEffect["log"]): number {
  const bytes = previousBytes + logBytes(log);

  if (bytes > MAX_LOG_BYTES) {
    throw new StoreRejectedError(`Attempt logs exceed the ${MAX_LOG_BYTES / 1024} KiB limit.`);
  }

  return bytes;
}

function logRecord(position: { seq: number; index: number; key: string }, effect: LogEffect) {
  return {
    ...effect.log,
    runId: effect.executionKey.runId,
    seq: position.seq,
    position: {
      kind: "node" as const,
      executionKey: position.key,
      attempt: effect.attempt,
      index: position.index,
    },
    level: "info" as const,
    at: utc(effect.at),
  };
}

type ReplayRow = { log_index: number; record: string };

type Position = {
  executionKey: LogEffect["executionKey"];
  key: string;
  attempt: number;
  next: number;
  bytes?: number;
  replay?: ReplayRow[];
};

function position(write: SqlWrite, { executionKey, attempt }: LogEffect): Position {
  const key = executionKeyString(executionKey);

  const next =
    write.db
      .query<{ idx: number }, [string, number]>(
        "SELECT COALESCE(MAX(log_index),-1)+1 AS idx FROM logs WHERE execution_key=? AND attempt=?",
      )
      .get(key, attempt)?.idx ?? 0;

  return { executionKey, key, attempt, next };
}

function saveUsage(write: SqlWrite, current: Position | undefined) {
  if (current?.bytes !== undefined) {
    write.db
      .query(
        "INSERT INTO log_attempt_usage VALUES (?,?,?) ON CONFLICT(execution_key,attempt) DO UPDATE SET bytes=excluded.bytes",
      )
      .run(current.key, current.attempt, current.bytes);
  }
}

// Receipt reconciliation normally replays the live prefix in order. Fetch a bounded
// window and still verify each index, including repeats within this transaction.
function checkReplay(write: SqlWrite, current: Position, index: number, effect: LogEffect) {
  const offset = index - (current.replay?.[0]?.log_index ?? 0);
  let row = current.replay?.[offset];

  if (row?.log_index !== index) {
    current.replay = write.db
      .query<ReplayRow, [string, number, number]>(
        "SELECT log_index,record FROM logs WHERE execution_key=? AND attempt=? AND log_index>=? ORDER BY log_index LIMIT 64",
      )
      .all(current.key, effect.attempt, index);
    row = current.replay[0];
  }

  const saved = row?.log_index === index ? decodeLog(row.record) : undefined;
  const data = saved?.data ?? null;

  if (
    !saved ||
    saved.message !== effect.log.message ||
    (data !== effect.log.data && canonicalJson(data) !== canonicalJson(effect.log.data))
  ) {
    throw new StoreRejectedError(`Attempt log index ${index} differs from the published log.`);
  }
}

function insertLog(write: SqlWrite, effect: LogEffect, key: string, index: number, seq: number) {
  const runId = effect.executionKey.runId;
  const record = logRecord({ key, seq, index }, effect);
  const encoded = JSON.stringify(record);
  write.db
    .query(
      "INSERT INTO logs(run_id,execution_key,attempt,log_index,seq,record,node_id,at,level,message,data_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      runId,
      key,
      effect.attempt,
      index,
      seq,
      encoded,
      effect.executionKey.nodeId,
      record.at,
      record.level,
      record.message,
      record.data === undefined ? 0 : outputBytes(record.data),
    );
  emitLog(write, record, effect.executionKey.nodeId, encoded);
}

// The immediate transaction owns the next sequence for this run. Keep only the current
// attempt in memory and flush its byte count before switching to another one.
export class LogBatch {
  private current?: Position;
  private seq?: number;

  constructor(
    private readonly write: SqlWrite,
    private readonly runId: string,
  ) {}

  append(effect: LogEffect) {
    const { write, runId } = this;

    if (
      !this.current ||
      this.current.attempt !== effect.attempt ||
      !sameExecution(this.current.executionKey, effect.executionKey)
    ) {
      this.flush();
      this.current = position(write, effect);
    }

    const current = this.current;
    const { key } = current;
    const index = effect.index ?? current.next;

    if (!Number.isSafeInteger(index) || index < 0 || index > current.next) {
      throw new StoreRejectedError(`Attempt log index ${index} is outside the published prefix.`);
    }

    if (index < current.next) {
      checkReplay(write, current, index, effect);

      return;
    }

    this.seq ??=
      write.db
        .query<{ seq: number }, [string]>(
          "SELECT COALESCE(MAX(seq),0)+1 AS seq FROM logs WHERE run_id=?",
        )
        .get(runId)?.seq ?? 1;
    current.bytes ??=
      write.db
        .query<{ bytes: number }, [string, number]>(
          "SELECT bytes FROM log_attempt_usage WHERE execution_key=? AND attempt=?",
        )
        .get(key, effect.attempt)?.bytes ?? 0;

    current.bytes = checkLogBytes(current.bytes, effect.log);
    insertLog(write, effect, key, index, this.seq);
    current.next++;
    this.seq++;
  }

  flush() {
    saveUsage(this.write, this.current);
    this.current = undefined;
  }
}

export function readLogs(ctx: SqlContext, runId: string, after: number, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new StoreRejectedError(`Log page limit ${limit} must be a positive integer.`);
  }

  return ctx.db
    .query<{ record: string }, [string, number, number]>(
      "SELECT record FROM logs WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?",
    )
    .all(runId, after, Math.min(limit, PAGE_LIMIT))
    .map((row) => decodeLog(row.record));
}

export function readLog(ctx: SqlContext, id: number) {
  const row = ctx.db
    .query<{ record: string }, [number]>("SELECT record FROM logs WHERE id=?")
    .get(id);

  return row ? { id, log: decodeLog(row.record) } : undefined;
}
