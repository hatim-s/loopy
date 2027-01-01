import { PAGE_LIMIT } from "@loopy/contract";
import {
  executionKeyString,
  isRecord,
  type Json,
  type LogRecord,
  MAX_LOG_BYTES,
  outputBytes,
  type StoreEffect,
} from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import { emitLog } from "./events";
import { StoreRejectedError } from "./operation";
import { decodeLog } from "./rows";
import { utc } from "./timestamps";

type LogEffect = Extract<StoreEffect, { kind: "write_log" }>;

type ReplayRow = { log_index: number; record: string };

type Position = {
  key: string;
  attempt: number;
  next: number;
  seq: number;
  bytes: number;
  changed?: true;
  replay?: ReplayRow[];
};

function readPosition(write: SqlWrite, key: string, attempt: number, runId: string): Position {
  const row = write.db
    .query<Pick<Position, "next" | "seq" | "bytes">, [string, number, string]>(
      `SELECT
        (SELECT COALESCE(MAX(log_index),-1)+1 FROM logs WHERE execution_key=?1 AND attempt=?2) AS next,
        (SELECT COALESCE(MAX(seq),0)+1 FROM logs WHERE run_id=?3) AS seq,
        COALESCE((SELECT bytes FROM log_attempt_usage WHERE execution_key=?1 AND attempt=?2),0) AS bytes`,
    )
    .get(key, attempt, runId);

  return { key, attempt, ...(row ?? { next: 0, seq: 1, bytes: 0 }) };
}

// Receipts can reorder object keys and log depth is bounded only by the byte limit.
function sameLogData(left: Json, right: Json): boolean {
  const pairs: [Json, Json][] = [[left, right]];

  while (pairs.length) {
    const [a, b] = pairs.pop()!;

    if (a === b) {
      continue;
    }

    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) {
        return false;
      }

      for (const [i, value] of a.entries()) {
        pairs.push([value, b[i]!]);
      }

      continue;
    }

    if (!isRecord(a) || !isRecord(b)) {
      return false;
    }

    const keys = Object.keys(a);

    if (keys.length !== Object.keys(b).length || keys.some((key) => !Object.hasOwn(b, key))) {
      return false;
    }

    for (const key of keys) {
      pairs.push([a[key]!, b[key]!]);
    }
  }

  return true;
}

// Receipt reconciliation normally replays the live prefix in order. Fetch a bounded
// window and still verify each index, including repeats within this transaction.
function checkReplay(write: SqlWrite, current: Position, index: number, log: LogEffect["log"]) {
  const offset = index - (current.replay?.[0]?.log_index ?? 0);
  let row = current.replay?.[offset];

  if (row?.log_index !== index) {
    current.replay = write.db
      .query<ReplayRow, [string, number, number]>(
        "SELECT log_index,record FROM logs WHERE execution_key=? AND attempt=? AND log_index>=? ORDER BY log_index LIMIT 64",
      )
      .all(current.key, current.attempt, index);
    row = current.replay[0];
  }

  const saved = row?.log_index === index ? decodeLog(row.record) : undefined;

  if (!saved || saved.message !== log.message || !sameLogData(saved.data ?? null, log.data)) {
    throw new StoreRejectedError(`Attempt log index ${index} differs from the published log.`);
  }
}

// The immediate write lock keeps each prefix stable until the batch commits or rolls back. Keep
// only the current attempt in memory and store its byte count before switching to another one.
export class LogBatch {
  private current?: Position;

  constructor(private readonly write: SqlWrite) {}

  append(effect: LogEffect, key = executionKeyString(effect.executionKey)) {
    const { write } = this;
    const { attempt, log } = effect;
    const { runId, nodeId } = effect.executionKey;

    if (this.current?.key !== key || this.current.attempt !== attempt) {
      this.flush();
      this.current = readPosition(write, key, attempt, runId);
    }

    const { current } = this;
    const { next, seq } = current;
    const index = effect.index ?? next;

    if (!Number.isSafeInteger(index) || index < 0 || index > next) {
      throw new StoreRejectedError(`Attempt log index ${index} is outside the published prefix.`);
    }

    if (index < next) {
      checkReplay(write, current, index, log);

      return;
    }

    const dataBytes = outputBytes(log.data);
    // Count the envelope separately so measuring the attempt does not encode the data twice.
    const overhead = outputBytes({ ...log, data: null }) - "null".length;
    const bytes = current.bytes + overhead + dataBytes;

    if (bytes > MAX_LOG_BYTES) {
      throw new StoreRejectedError(`Attempt logs exceed the ${MAX_LOG_BYTES / 1024} KiB limit.`);
    }

    const record: LogRecord = {
      ...log,
      runId,
      seq,
      position: { kind: "node", executionKey: key, attempt, index },
      level: "info",
      at: utc(effect.at),
    };

    write.db
      .query(
        "INSERT INTO logs(run_id,execution_key,attempt,log_index,seq,record,node_id,at,level,message,data_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        runId,
        key,
        attempt,
        index,
        seq,
        JSON.stringify(record),
        nodeId,
        record.at,
        record.level,
        record.message,
        dataBytes,
      );
    emitLog(write, record, nodeId);
    current.seq++;
    current.next++;
    current.bytes = bytes;
    current.changed = true;
  }

  flush() {
    const { current, write } = this;

    if (current?.changed) {
      write.db
        .query(
          "INSERT INTO log_attempt_usage VALUES (?,?,?) ON CONFLICT(execution_key,attempt) DO UPDATE SET bytes=excluded.bytes",
        )
        .run(current.key, current.attempt, current.bytes);
    }

    this.current = undefined;
  }
}

export function readLogs(
  ctx: SqlContext,
  runId: string,
  after: number,
  limit: number,
  order?: "asc" | "desc",
) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new StoreRejectedError(`Log page limit ${limit} must be a positive integer.`);
  }

  return ctx.db
    .query<{ record: string }, [string, number, number]>(
      `SELECT record FROM logs WHERE run_id=? AND seq>? ORDER BY seq ${order === "desc" ? "DESC" : "ASC"} LIMIT ?`,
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
