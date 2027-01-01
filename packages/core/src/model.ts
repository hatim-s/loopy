import { Schema, Tuple } from "effect";
import { counter, struct } from "./codec";
import { executionKeySchema } from "./graph/key";
import { NODE_RUN_STATUSES, nodeRunSchema } from "./graph/node-run";
import { outputSchema } from "./graph/values";
import { jsonSchema } from "./json";

/** What a finished command produced. Its parser bundle reads this on stdin. */
export type ParserInput = { stdout: string; stderr: string; exitCode: number };

export const RUN_STATUSES = [
  "queued",
  "running",
  "suspended",
  "pausing",
  "paused",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export const runStatusSchema = Schema.Literals(RUN_STATUSES);

export type RunStatus = Schema.Schema.Type<typeof runStatusSchema>;

export const runOutcomeSchema = Schema.Union([
  struct({ status: Schema.Literal("succeeded"), output: jsonSchema }),
  struct({ status: Schema.Literal("failed"), error: Schema.String }),
  struct({ status: Schema.Literal("cancelled") }),
]);

export type RunOutcome = Schema.Schema.Type<typeof runOutcomeSchema>;

// Persisted runs and their public views differ in ownership and display metadata.
export function runSchema<const F extends Schema.Struct.Fields>(extra: F) {
  const runBaseSchema = struct({
    id: Schema.String,
    slug: Schema.String,
    revision: Schema.String,
    workspace: Schema.String,
    input: jsonSchema,
    createdAt: Schema.String,
    updatedAt: Schema.String,
    ...extra,
  });

  return Schema.Union([
    struct({ ...runBaseSchema.fields, status: Schema.Literal("queued") }),
    struct({ ...runBaseSchema.fields, status: Schema.Literal("running") }),
    struct({ ...runBaseSchema.fields, status: Schema.Literal("pausing") }),
    struct({ ...runBaseSchema.fields, status: Schema.Literal("paused") }),
    struct({ ...runBaseSchema.fields, status: Schema.Literal("cancelling") }),
    struct({
      ...runBaseSchema.fields,
      status: Schema.Literal("suspended"),
      wakeAt: Schema.NullOr(Schema.String),
    }),
    ...runOutcomeSchema.mapMembers(Tuple.map(Schema.fieldsAssign(runBaseSchema.fields))).members,
  ]);
}

const runRecordSchema = runSchema({
  owner: Schema.optional(
    struct({
      token: Schema.String,
      pid: Schema.NullOr(Schema.Int),
      host: Schema.String,
      heartbeatAt: Schema.String,
    }),
  ),
});

export type RunRecord = Schema.Schema.Type<typeof runRecordSchema>;

export const LOG_LEVELS = ["info", "warn", "error"] as const;

const logPositionSchema = struct({
  kind: Schema.Literal("node"),
  executionKey: Schema.String,
  attempt: counter,
  index: counter,
});

export type LogPosition = Schema.Schema.Type<typeof logPositionSchema>;

export const logRecordSchema = struct({
  runId: Schema.String,
  seq: counter,
  position: logPositionSchema,
  level: Schema.Literals(LOG_LEVELS),
  message: Schema.String,
  data: Schema.optional(jsonSchema),
  at: Schema.String,
});

export type LogRecord = Schema.Schema.Type<typeof logRecordSchema>;

export const hookRecordSchema = struct({
  token: Schema.String,
  runId: Schema.String,
  seq: counter,
  name: Schema.String,
  createdAt: Schema.String,
  payload: Schema.optional(jsonSchema),
  resolvedAt: Schema.optional(Schema.String),
  expiredAt: Schema.optional(Schema.String),
});

export type HookRecord = Schema.Schema.Type<typeof hookRecordSchema>;

export const waitRecordSchema = struct({
  ...hookRecordSchema.fields,
  executionKey: executionKeySchema,
  schema: outputSchema,
});

export type WaitRecord = Schema.Schema.Type<typeof waitRecordSchema>;

export const scheduleSchema = struct({
  version: Schema.Int,
  workspace: Schema.String,
  slug: Schema.String,
  cron: Schema.String,
  tz: Schema.String,
  input: jsonSchema,
  enabled: Schema.Boolean,
  lastFireKey: Schema.optional(Schema.String),
  nextFireAt: Schema.String,
});

export type Schedule = Schema.Schema.Type<typeof scheduleSchema>;

// The last failure of the saved version; a null retry means firing disabled the schedule.
export const scheduleFailureSchema = Schema.NullOr(
  struct({ error: Schema.String, retryAt: Schema.NullOr(Schema.String) }),
);

const TERMINAL_RUN_STATUSES = [
  "succeeded",
  "failed",
  "cancelled",
] as const satisfies readonly RunStatus[];

export function isTerminalRun(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.some((terminal) => terminal === status);
}

const eventFields = {
  sequence: counter,
  at: Schema.String,
  txn: Schema.String,
  runId: Schema.NullOr(Schema.String),
};

export const runtimeEventMembers = {
  run: struct({
    ...eventFields,
    entity: Schema.Literal("run"),
    kind: Schema.Literals([
      "created",
      "claimed",
      "heartbeat",
      "suspended",
      "pause_requested",
      "paused",
      "cancel_requested",
      "woken",
      "released",
      "finished",
    ]),
    record: runRecordSchema,
  }),
  node: struct({
    ...eventFields,
    entity: Schema.Literal("node"),
    kind: Schema.Literals(NODE_RUN_STATUSES),
    record: nodeRunSchema,
  }),
  log: struct({
    ...eventFields,
    entity: Schema.Literal("log"),
    kind: Schema.Literal("written"),
    record: logRecordSchema,
  }),
  hook: struct({
    ...eventFields,
    entity: Schema.Literal("hook"),
    kind: Schema.Literals(["created", "resolved", "expired"]),
    record: hookRecordSchema,
  }),
  schedule: struct({
    ...eventFields,
    entity: Schema.Literal("schedule"),
    kind: Schema.Literals(["saved", "fired", "skipped", "failed"]),
    // Each event states the current failure, so a stream consumer never infers it from the kind.
    record: struct({ ...scheduleSchema.fields, failure: scheduleFailureSchema }),
  }),
  scheduleDeleted: struct({
    ...eventFields,
    entity: Schema.Literal("schedule"),
    kind: Schema.Literal("deleted"),
    record: struct({ workspace: Schema.String, slug: Schema.String }),
  }),
} as const;

export const runtimeEventSchema = Schema.Union([
  runtimeEventMembers.run,
  runtimeEventMembers.node,
  runtimeEventMembers.log,
  runtimeEventMembers.hook,
  runtimeEventMembers.schedule,
  runtimeEventMembers.scheduleDeleted,
]);

export type RuntimeEvent = Schema.Schema.Type<typeof runtimeEventSchema>;

export const RUNTIME_EVENT_ENTITIES = [
  "run",
  "node",
  "log",
  "hook",
  "schedule",
] as const satisfies readonly RuntimeEvent["entity"][];

export type RuntimeEventChange<T = RuntimeEvent> = T extends RuntimeEvent
  ? Omit<T, "sequence" | "at" | "txn">
  : never;
