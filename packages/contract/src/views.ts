import {
  counter,
  EXECUTION_MODES,
  hookRecordSchema,
  jsonSchema,
  LOOPY_SCOPES,
  nodeRunSchema,
  positiveInt,
  recordSpecSchema,
  runOutcomeSchema,
  runtimeEventMembers,
  scheduleFailureSchema,
  scheduleSchema,
  struct,
} from "@loopy/core";
import { Schema, Struct, Tuple } from "effect";
import { statusCountsSchema } from "./dashboard";

const runBaseSchema = struct({
  id: Schema.String,
  slug: Schema.String,
  revision: Schema.String,
  workspace: Schema.String,
  input: jsonSchema,
  truncatedFields: Schema.optional(
    struct({ input: Schema.optional(counter), output: Schema.optional(counter) }),
  ),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  owner: Schema.NullOr(
    struct({
      pid: Schema.NullOr(counter),
      host: Schema.String,
      heartbeatAt: Schema.String,
    }),
  ),
  ownerStale: Schema.Boolean,
  waitingOn: Schema.NullOr(
    struct({
      hook: Schema.String,
      token: Schema.String,
      seq: counter,
      expiresAt: Schema.NullOr(Schema.String),
      since: Schema.String,
    }),
  ),
});

export const runViewSchema = Schema.Union([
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

export type RunView = Schema.Schema.Type<typeof runViewSchema>;

export const scheduleViewSchema = struct({
  ...scheduleSchema.fields,
  lastFireKey: Schema.NullOr(Schema.String),
  failure: scheduleFailureSchema,
});

export type ScheduleView = Schema.Schema.Type<typeof scheduleViewSchema>;

export const loopyViewSchema = struct({
  slug: Schema.String,
  // The selected workspace; graph and start requests send it back.
  workspace: Schema.String,
  description: Schema.NullOr(Schema.String),
  scope: Schema.Literals(LOOPY_SCOPES),
  mode: Schema.Literals(EXECUTION_MODES),
  input: Schema.Union([recordSpecSchema, Schema.Literal("schema")]),
  // A definition may declare a schedule that was never saved, so it has no state to fire from.
  schedule: Schema.NullOr(
    Schema.Union([
      struct({ state: Schema.Literal("declared"), cron: Schema.String, tz: Schema.String }),
      struct({
        state: Schema.Literal("saved"),
        cron: Schema.String,
        tz: Schema.String,
        enabled: Schema.Boolean,
        nextFireAt: Schema.String,
      }),
    ]),
  ),
  lastRun: Schema.NullOr(runViewSchema),
  counts: statusCountsSchema,
  latestRuns: Schema.Array(runViewSchema).pipe(Schema.mutable).check(Schema.isMaxLength(10)),
});

export type LoopyView = Schema.Schema.Type<typeof loopyViewSchema>;

export const runSnapshotViewSchema = struct({
  run: runViewSchema,
  hasUncertainExecutions: Schema.Boolean,
  nodeRuns: Schema.Array(nodeRunSchema).pipe(Schema.mutable),
  nodeRunsNext: Schema.NullOr(Schema.String),
  truncatedOutputs: Schema.Record(Schema.String, Schema.mutableKey(counter)),
  hooksTruncated: Schema.Boolean,
  hooks: Schema.Array(hookRecordSchema).pipe(Schema.mutable),
  cursor: counter,
  epoch: Schema.String,
});

export type RunSnapshotView = Schema.Schema.Type<typeof runSnapshotViewSchema>;

export const daemonViewSchema = struct({
  pid: Schema.NullOr(counter),
  /** The Loopy package version the daemon started from. */
  version: Schema.String,
  startedAt: Schema.String,
  concurrency: positiveInt,
  running: counter,
  nextWakeAt: Schema.NullOr(Schema.String),
});

export type DaemonView = Schema.Schema.Type<typeof daemonViewSchema>;

export const serverEventSchema = Schema.Union([
  runtimeEventMembers.run.mapFields(Struct.assign({ record: Schema.mutableKey(runViewSchema) })),
  runtimeEventMembers.node.mapFields(
    Struct.assign({ truncatedOutputBytes: Schema.optional(Schema.mutableKey(counter)) }),
  ),
  runtimeEventMembers.log,
  runtimeEventMembers.hook,
  runtimeEventMembers.schedule.mapFields(
    Struct.assign({ record: Schema.mutableKey(scheduleViewSchema) }),
  ),
  runtimeEventMembers.scheduleDeleted,
]);

export type ServerEvent = Schema.Schema.Type<typeof serverEventSchema>;

export const cursorViewSchema = struct({
  cursor: counter,
  epoch: Schema.String,
});

export type CursorView = Schema.Schema.Type<typeof cursorViewSchema>;
