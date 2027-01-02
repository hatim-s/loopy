import type { RunPageQuery, RunPreview } from "@loopy/contract";
import {
  jsonSchema,
  logRecordSchema,
  MAX_PREVIEW_BYTES,
  nodeRunSchema,
  type RunRecord,
  runtimeEventSchema,
  type Schedule,
  waitRecordSchema,
} from "@loopy/core";
import { Schema } from "effect";
import type { SqlDriver } from "./driver";
import { StoredDataError } from "./operation";
import { storedDecoder, storedValueDecoder } from "./row-codec";

export type RunRow = {
  id: string;
  slug: string;
  revision: string;
  workspace: string;
  input_json: string;
  status: RunRecord["status"];
  output_json: string | null;
  error: string | null;
  wake_at: string | null;
  created_at: string;
  updated_at: string;
  owner_token: string | null;
  owner_pid: number | null;
  owner_host: string | null;
  heartbeat_at: string | null;
};

export type RunPreviewSizes = { input_bytes: number | null; output_bytes: number | null };

export function annotateRun(run: RunRecord, row: RunPreviewSizes): RunPreview {
  if (row.input_bytes === null && row.output_bytes === null) {
    return run;
  }

  const truncatedFields: NonNullable<RunPreview["truncatedFields"]> = {};

  if (row.input_bytes !== null) {
    truncatedFields.input = row.input_bytes;
  }

  if (row.output_bytes !== null) {
    truncatedFields.output = row.output_bytes;
  }

  return { ...run, truncatedFields };
}

type Payload = RunPageQuery["payload"] | "returning";

function previewColumn(field: "input" | "output", payload: Payload, db?: SqlDriver) {
  const column = `${payload === "returning" ? "" : "r."}${field}_json`;

  const size = db?.supportsOctetLength
    ? `octet_length(${column})`
    : `length(CAST(${column} AS BLOB))`;

  if (payload === "omit" || (field === "input" && payload === "omit-input")) {
    return `CASE WHEN ${column} IS NOT NULL THEN 'null' END AS ${field}_json, ${size} AS ${field}_bytes`;
  }

  const large = `${size}>${MAX_PREVIEW_BYTES}`;

  // SQLite accepts a NUL suffix and overflowing numbers. Fall back to the decoder
  // before committing an event if the stored text is not finite JSON.
  const truncate =
    payload === "returning"
      ? `${large} AND json_valid(${column})
    AND json(${column})=${column}
    AND NOT EXISTS(SELECT 1 FROM json_tree(runs.${column}) WHERE typeof(atom)='real'
      AND (atom > ${Number.MAX_VALUE} OR atom < -${Number.MAX_VALUE}))`
      : large;

  return `CASE WHEN ${truncate} THEN 'null' ELSE ${column} END AS ${field}_json,
    CASE WHEN ${large} THEN ${size} END AS ${field}_bytes`;
}

const RUN_FIELDS =
  "id,slug,revision,workspace,status,error,wake_at,created_at,updated_at,owner_token,owner_pid,owner_host,heartbeat_at";

const SELECT_FIELDS = RUN_FIELDS.split(",")
  .map((field) => `r.${field}`)
  .join(",");

export function runPreviewColumns(payload?: Payload, db?: SqlDriver) {
  const fields = payload === "returning" ? RUN_FIELDS : SELECT_FIELDS;

  return `${fields},${previewColumn("input", payload, db)},${previewColumn("output", payload, db)}`;
}

export type PreviewRunRow = RunRow & RunPreviewSizes;

export function previewRun(row: PreviewRunRow): RunPreview {
  // A fallback to the full decoder can leave a byte count on an unabridged field.
  return annotateRun(rowToRun(row), {
    input_bytes: row.input_json === "null" ? row.input_bytes : null,
    output_bytes: row.output_json === "null" ? row.output_bytes : null,
  });
}

export type ScheduleRow = {
  version: number;
  workspace: string;
  slug: string;
  cron: string;
  tz: string;
  input_json: string;
  enabled: number;
  last_fire_key: string | null;
  next_fire_at: string;
  definition_source: string | null;
};

export type EventRow = {
  sequence: number;
  at: string;
  txn: string;
  entity: string;
  kind: string;
  run_id: string | null;
  record: string;
};

const decodeJson = storedDecoder(jsonSchema, "runs/schedules JSON");

export const decodeLog = storedDecoder(logRecordSchema, "logs");

export const decodeNodeRun = storedDecoder(nodeRunSchema, "node_runs/node_attempts");

export const decodeWait = storedDecoder(waitRecordSchema, "waits");

export function decodeRunOutput(row: Pick<RunRow, "id" | "output_json">) {
  if (row.output_json === null) {
    throw new StoredDataError(`Run '${row.id}' succeeded without output. Restore valid storage.`);
  }

  return decodeJson(row.output_json);
}

function outcome(row: RunRow) {
  switch (row.status) {
    case "succeeded":
      return { status: row.status, output: decodeRunOutput(row) };

    case "failed": {
      if (row.error === null) {
        throw new StoredDataError(
          `Run '${row.id}' failed without an error. Restore valid storage.`,
        );
      }

      return { status: row.status, error: row.error };
    }

    case "suspended":
      return { status: row.status, wakeAt: row.wake_at };
    default:
      return { status: row.status };
  }
}

export function rowToRun(row: RunRow): RunRecord {
  const run: RunRecord = {
    id: row.id,
    slug: row.slug,
    revision: row.revision,
    workspace: row.workspace,
    input: decodeJson(row.input_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...outcome(row),
  };

  if (row.owner_token !== null && row.owner_host !== null && row.heartbeat_at !== null) {
    run.owner = {
      token: row.owner_token,
      pid: row.owner_pid,
      host: row.owner_host,
      heartbeatAt: row.heartbeat_at,
    };
  }

  return run;
}

export function rowToSchedule(row: Omit<ScheduleRow, "definition_source">): Schedule {
  const schedule: Schedule = {
    version: row.version,
    workspace: row.workspace,
    slug: row.slug,
    cron: row.cron,
    tz: row.tz,
    input: decodeJson(row.input_json),
    enabled: row.enabled === 1,
    nextFireAt: row.next_fire_at,
  };

  if (row.last_fire_key !== null) {
    schedule.lastFireKey = row.last_fire_key;
  }

  return schedule;
}

const decodeEvent = storedValueDecoder(runtimeEventSchema, "events");

const decodeEventRecord = storedDecoder(Schema.Unknown, "events");

export function rowToEvent(row: EventRow) {
  return decodeEvent({
    entity: row.entity,
    kind: row.kind,
    record: decodeEventRecord(row.record),
    sequence: row.sequence,
    at: row.at,
    txn: row.txn,
    runId: row.run_id,
  });
}
