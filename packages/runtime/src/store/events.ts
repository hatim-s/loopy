import { DASHBOARD_NODE_BYTES, type EventBatch, type EventsQuery } from "@loopy/contract/server";
import {
  executionKeyString,
  type LogRecord,
  MAX_PREVIEW_BYTES,
  type RuntimeEventChange,
} from "@loopy/core";
import type { SqlContext, SqlWrite } from "./context";
import { StoredDataError } from "./operation";
import { annotateRun, type EventRow, type RunPreviewSizes, rowToEvent } from "./rows";
import { utc } from "./timestamps";

export const EVENT_RETENTION = { maxAgeMs: 86_400_000, maxRows: 100_000 } as const;

// Nodes and logs have already been persisted in this transaction. Reuse their exact JSON.
function eventRecord(change: RuntimeEventChange): [string, string | number] {
  switch (change.entity) {
    case "run": {
      // Attach the exact stored JSON inside this transaction, including values beyond SQLite's JSON depth limit.
      const fields = {
        ...change.record,
        input: undefined,
        output: undefined,
        truncatedFields: undefined,
      };

      const output = change.record.status === "succeeded" ? ` || ',"output":' || output_json` : "";

      return [
        `(SELECT ?6 || ',"input":' || input_json${output} || '}' FROM runs WHERE id=?5)`,
        JSON.stringify(fields).slice(0, -1),
      ];
    }

    case "node":
      return [
        "(SELECT record FROM node_runs WHERE run_id=?5 AND execution_key=?6)",
        executionKeyString(change.record.key),
      ];
    case "log":
      return ["(SELECT record FROM logs WHERE run_id=?5 AND seq=?6)", change.record.seq];
    default:
      return ["?6", JSON.stringify(change.record)];
  }
}

function append(write: SqlWrite, change: RuntimeEventChange, nodeId: string | null): void {
  const scoped = change.entity === "run" || change.entity === "schedule";
  const [source, value] = eventRecord(change);

  // Persist every event. Only fetch a sequence and retain the record for a live subscriber.
  const subscribed = write.listeners.subscribed(change);

  const statement = write.db.query<Pick<EventRow, "sequence">>(
    `INSERT INTO events(at,txn,entity,kind,run_id,record,node_id,slug,workspace)
     VALUES (?,?,?,?,?,${source},?,?,?)${subscribed ? " RETURNING sequence" : ""}`,
  );

  const values = [
    write.at,
    write.txn,
    change.entity,
    change.kind,
    change.runId,
    value,
    nodeId,
    scoped ? change.record.slug : null,
    scoped ? change.record.workspace : null,
  ];

  const row = subscribed ? statement.get(...values) : statement.run(...values);

  if (!row || ("changes" in row && row.changes === 0)) {
    throw new StoredDataError("Event was not appended. Restore storage.");
  }

  if ("sequence" in row) {
    write.events.push({ ...change, sequence: row.sequence, at: write.at, txn: write.txn });
  }
}

export function emit(
  write: SqlWrite,
  change: Exclude<RuntimeEventChange, { entity: "log" }>,
): void {
  append(write, change, change.entity === "node" ? change.record.key.nodeId : null);
}

export function emitLog(write: SqlWrite, record: LogRecord, nodeId: string): void {
  append(write, { entity: "log", kind: "written", runId: record.runId, record }, nodeId);
}

const EVENT_FIELDS = "sequence,at,txn,entity,kind,run_id";

const READ_EVENT = `SELECT ${EVENT_FIELDS},record FROM events`;

// SQLite's JSON depth limit is lower than the wire codec's. The service can project
// the original record when SQLite cannot, and the stored decoder still checks it.
function eventProjection(mode: "default" | "dashboard" | "follow") {
  const cap = mode === "follow" ? 0 : MAX_PREVIEW_BYTES;
  const nodeLimit = mode === "dashboard" ? DASHBOARD_NODE_BYTES : MAX_PREVIEW_BYTES;
  const size = (field: "input" | "output") => `length(CAST(record->'$.${field}' AS BLOB))`;
  const input = size("input");
  const output = size("output");

  const stripLog =
    mode === "dashboard" ? "WHEN entity='log' THEN json_remove(record,'$.data')" : "";

  return `SELECT ${EVENT_FIELDS},input_bytes,output_bytes,
    CASE WHEN NOT json_valid(record) THEN record
      ${stripLog}
      WHEN entity='node' THEN json_remove(CASE WHEN output_bytes IS NULL THEN record
        ELSE json_replace(record,'$.output',NULL) END,'$.inputView')
      WHEN input_bytes IS NOT NULL AND output_bytes IS NOT NULL THEN json_replace(record,'$.input',NULL,'$.output',NULL)
      WHEN input_bytes IS NOT NULL THEN json_replace(record,'$.input',NULL)
      WHEN output_bytes IS NOT NULL THEN json_replace(record,'$.output',NULL)
      ELSE record END AS record
    FROM (SELECT ${EVENT_FIELDS},record,
       CASE WHEN entity='run' AND json_valid(record) AND ${input}>${cap} THEN ${input} END AS input_bytes,
       CASE WHEN NOT json_valid(record) THEN NULL
         WHEN entity='run' AND ${output}>${cap} THEN ${output}
         WHEN entity='node' AND kind='succeeded' AND ${output}>${nodeLimit} THEN ${output}
       END AS output_bytes
    FROM events)`;
}

const DEFAULT_EVENT = eventProjection("default");

const DASHBOARD_EVENT = eventProjection("dashboard");

const FOLLOW_EVENT = eventProjection("follow");

export function readEvents(ctx: SqlContext, after: number, limit: number) {
  return ctx.db
    .query<EventRow, [number, number]>(`${READ_EVENT} WHERE sequence>? ORDER BY sequence LIMIT ?`)
    .all(after, limit)
    .map(rowToEvent);
}

export function readTransactionEvents(ctx: SqlContext, txn: string, after: number) {
  return ctx.db
    .query<EventRow, [string, number]>(`${READ_EVENT} WHERE txn=? AND sequence>? ORDER BY sequence`)
    .all(txn, after)
    .map(rowToEvent);
}

const HEAD = "COALESCE((SELECT seq FROM sqlite_sequence WHERE name='events'),0)";

const OLDEST =
  "COALESCE((SELECT MIN(sequence) FROM events), (SELECT seq + 1 FROM sqlite_sequence WHERE name='events'))";

// Reject split transactions even when their remaining events would be hidden by the subscription.
export function readEventBatch(
  ctx: SqlContext,
  { after, epoch, runId, watch }: EventsQuery,
): EventBatch | undefined {
  let filter = runId === undefined ? "" : " AND run_id=?2";

  if (watch === "status") {
    filter += " AND entity='run'";
  } else if (watch === "logs") {
    filter += " AND entity IN ('run','log')";
  }

  const args = runId === undefined ? [] : [runId];

  const bounds = ctx.db
    .query<{
      epoch: string;
      head: number;
      oldest: number | null;
      split: number;
      last: number | null;
    }>(
      `SELECT value AS epoch,${HEAD} AS head,${OLDEST} AS oldest,
       EXISTS(SELECT 1 FROM events WHERE txn=(SELECT txn FROM events WHERE sequence=?1)
         AND sequence>?1) AS split,
       (SELECT MAX(sequence) FROM events WHERE txn=(
         SELECT txn FROM events WHERE sequence>?1${filter} ORDER BY sequence LIMIT 1
       )) AS last
     FROM meta WHERE key='epoch'`,
    )
    .get(after, ...args);

  if (!bounds) {
    throw new StoredDataError("Store epoch is missing. Recreate the database.");
  }

  if (
    bounds.epoch !== epoch ||
    after > bounds.head ||
    bounds.split ||
    (bounds.oldest !== null && after < bounds.oldest - 1)
  ) {
    return undefined;
  }

  if (bounds.last === null) {
    return { cursor: bounds.head, events: [] };
  }

  const condition = `WHERE txn=(SELECT txn FROM events WHERE sequence=?1)${filter} ORDER BY sequence`;

  const select =
    watch === undefined ? DEFAULT_EVENT : watch === "dashboard" ? DASHBOARD_EVENT : FOLLOW_EVENT;

  const events = ctx.db
    .query<EventRow & RunPreviewSizes>(`${select} ${condition}`)
    .all(bounds.last, ...args)
    .map((row) => {
      const event = rowToEvent(row);

      if (event.entity === "run") {
        return { ...event, record: annotateRun(event.record, row) };
      }

      return event.entity === "node" &&
        event.record.status === "succeeded" &&
        event.record.output === null &&
        row.output_bytes != null
        ? { ...event, truncatedOutputBytes: row.output_bytes }
        : event;
    });

  return { cursor: bounds.last, events };
}

export function readEvent(ctx: SqlContext, sequence: number) {
  const row = ctx.db.query<EventRow, [number]>(`${READ_EVENT} WHERE sequence=?`).get(sequence);

  return row ? rowToEvent(row) : undefined;
}

export function readOldestEventSequence(ctx: SqlContext) {
  return (
    ctx.db.query<{ oldest: number | null }, []>(`SELECT ${OLDEST} AS oldest`).get()?.oldest ??
    undefined
  );
}

export const CURSOR_COLUMNS = `(SELECT value FROM meta WHERE key='epoch') AS epoch, ${HEAD} AS cursor`;

export type CursorRow = { epoch: string | null; cursor: number };

export function decodeCursor(row: CursorRow | null | undefined) {
  if (!row || row.epoch === null) {
    throw new StoredDataError("Store epoch is missing. Recreate the database.");
  }

  return { epoch: row.epoch, cursor: row.cursor };
}

export function readEventCursor(ctx: SqlContext) {
  return decodeCursor(ctx.db.query<CursorRow, []>(`SELECT ${CURSOR_COLUMNS}`).get());
}

// Sequence gaps can overstate the row count. Only walk the retained rows if the cap might apply.
// Advancing through the last affected transaction prevents replaying a retained tail.
const PRUNE_EVENTS = `WITH limits(sequence) AS (
    SELECT MAX(sequence) FROM events INDEXED BY events_at WHERE at<?
    UNION ALL
    SELECT CASE WHEN ${HEAD}-${OLDEST}>=${EVENT_RETENTION.maxRows}
      THEN (SELECT sequence FROM events ORDER BY sequence DESC LIMIT 1 OFFSET ${EVENT_RETENTION.maxRows}) END
  ), transaction_end AS (
    SELECT MAX(sequence) AS sequence FROM events WHERE txn IN (
      SELECT txn FROM events WHERE sequence<=(SELECT MAX(sequence) FROM limits)
    )
  ) DELETE FROM events WHERE sequence<=(SELECT sequence FROM transaction_end)`;

export function pruneEvents(ctx: SqlContext, now: string): number {
  const cutoff = utc(Date.parse(utc(now)) - EVENT_RETENTION.maxAgeMs);

  return ctx.db.query(PRUNE_EVENTS).run(cutoff).changes;
}
