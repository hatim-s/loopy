import {
  jsonSchema,
  logRecordSchema,
  runStatusSchema,
  secretValueSchema,
  struct,
} from "@loopy/core";
import { Schema, SchemaGetter } from "effect";
import { isIsoDateTime, isoDateTime, pageLimit, queryCounter, queryPositiveInt } from "./codec";
import { putLoopyBodySchema, saveRevisionBodySchema } from "./compiled-loopy";
import {
  eventHistoryPageSchema,
  eventHistoryQuerySchema,
  executionDetailQuerySchema,
  executionDetailSchema,
  executionPageSchema,
  executionQuerySchema,
  globalLogsPageSchema,
  globalLogsQuerySchema,
  logDetailSchema,
  overviewQuerySchema,
  overviewSchema,
  runFilterFields,
  scheduleOverviewSchema,
  scopeCountsSchema,
  scopeItemsPageSchema,
  scopeItemsQuerySchema,
  scopesQuerySchema,
} from "./dashboard";
import { graphRevisionViewSchema, graphViewSchema } from "./graph";
import { DEFAULT_PAGE_SIZE, PAGE_LIMIT } from "./limits";
import { sourceArtifactSchema } from "./source-artifact";
import {
  cursorViewSchema,
  daemonViewSchema,
  loopyViewSchema,
  runSnapshotViewSchema,
  runSummaryViewSchema,
  runViewSchema,
  scheduleViewSchema,
  serverEventSchema,
} from "./views";

const emptySchema = Schema.Record(Schema.String, Schema.Never);

const workspaceQuerySchema = struct({ workspace: Schema.optional(Schema.String) });

const runParamsSchema = struct({ id: Schema.String });

// The ID breaks timestamp ties so every run remains reachable.
const runCursorSchema = Schema.String.check(
  Schema.makeFilter((cursor) => {
    const separator = cursor.indexOf("|");

    return (
      separator > 0 &&
      isIsoDateTime(cursor.slice(0, separator)) &&
      cursor.length > separator + 1 &&
      !cursor.slice(separator + 1).includes("|")
    );
  }),
);

const payloadQuery = struct({ payload: Schema.optional(Schema.Literals(["omit", "omit-input"])) });

export const runsQuerySchema = struct({
  ...payloadQuery.fields,
  ...runFilterFields,
  status: Schema.optional(Schema.Union([runStatusSchema, Schema.Literal("active")])),
  waiting: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      Schema.Literals(["true", "false"]).pipe(
        Schema.decodeTo(Schema.Boolean, {
          decode: SchemaGetter.transform((value) => value === "true"),
          encode: SchemaGetter.transform((value) =>
            value ? ("true" as const) : ("false" as const),
          ),
        }),
      ),
    ]),
  ),
  limit: pageLimit(DEFAULT_PAGE_SIZE),
  before: Schema.optional(runCursorSchema),
});

export type RunsQuery = Schema.Codec.Encoded<typeof runsQuerySchema>;

/** One page of runs, newest first, with the cursor of the next older page or null at the end. */
const runPageSchema = struct({
  runs: Schema.Array(runViewSchema).pipe(Schema.mutable),
  next: Schema.NullOr(runCursorSchema),
});

export type RunPage = Schema.Schema.Type<typeof runPageSchema>;

export function encodeRunCursor(run: { createdAt: string; id: string }): string {
  return `${run.createdAt}|${run.id}`;
}

export function decodeRunCursor(cursor: NonNullable<RunsQuery["before"]>) {
  const separator = cursor.indexOf("|");

  return { createdAt: cursor.slice(0, separator), id: cursor.slice(separator + 1) };
}

const logsQuerySchema = struct({
  limit: pageLimit(PAGE_LIMIT),
  after: Schema.optional(queryCounter),
  order: Schema.optional(Schema.Literals(["asc", "desc"])),
});

const eventsQuerySchema = struct({
  after: queryCounter,
  epoch: Schema.String,
  runId: Schema.optional(Schema.String),
  watch: Schema.optional(Schema.Literals(["status", "logs", "dashboard"])),
});

const startRunBodySchema = struct({
  input: jsonSchema,
  workspace: Schema.optional(Schema.String),
});

const resolveHookBodySchema = struct({ payload: jsonSchema });

export const putScheduleBodySchema = struct({
  cron: Schema.optional(Schema.String),
  tz: Schema.optional(Schema.String),
  input: Schema.optional(jsonSchema),
  enabled: Schema.optional(Schema.Boolean),
});

export type PutScheduleBody = Schema.Schema.Type<typeof putScheduleBodySchema>;

export const scheduleEnabledBodySchema = struct({ enabled: Schema.Boolean });

const slugParamsSchema = struct({ slug: Schema.String });

export const DEFAULT_PORT = 4310;

export type Route = {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly params: Schema.Codec<Readonly<Record<string, string | number>>, unknown>;
  readonly query: Schema.Codec<object, object>;
  readonly body: Schema.Codec<unknown, unknown>;
  readonly response: Schema.Codec<unknown, unknown>;
};

const get = {
  method: "GET",
  params: emptySchema,
  query: emptySchema,
  body: Schema.Undefined,
} as const;

const getRun = { ...get, params: runParamsSchema };

const getDefinition = { ...get, params: slugParamsSchema, query: workspaceQuerySchema };

const runAction = { ...getRun, method: "POST", response: runViewSchema } as const;

export const routes = {
  runSummary: {
    ...getRun,
    path: "/runs/:id/summary",
    query: payloadQuery,
    response: runSummaryViewSchema,
  },
  runOutput: {
    ...getRun,
    path: "/runs/:id/output",
    response: struct({ output: Schema.optional(jsonSchema) }),
  },
  runPayload: {
    ...getRun,
    path: "/runs/:id/payload",
    response: struct({ input: jsonSchema, output: Schema.optional(jsonSchema) }),
  },
  scopes: {
    ...getRun,
    path: "/runs/:id/scopes",
    query: scopesQuerySchema,
    response: Schema.Array(scopeCountsSchema).pipe(Schema.mutable),
  },
  overview: { ...get, path: "/overview", query: overviewQuerySchema, response: overviewSchema },
  executions: {
    ...getRun,
    path: "/runs/:id/executions",
    query: executionQuerySchema,
    response: executionPageSchema,
  },
  execution: {
    ...getRun,
    path: "/runs/:id/execution",
    query: executionDetailQuerySchema,
    response: executionDetailSchema,
  },
  scopeItems: {
    ...getRun,
    path: "/runs/:id/scope-items",
    query: scopeItemsQuerySchema,
    response: scopeItemsPageSchema,
  },
  globalLogs: {
    ...get,
    path: "/logs",
    query: globalLogsQuerySchema,
    response: globalLogsPageSchema,
  },
  log: {
    ...get,
    path: "/logs/:id",
    params: struct({ id: queryPositiveInt }),
    response: logDetailSchema,
  },
  eventHistory: {
    ...get,
    path: "/event-history",
    query: eventHistoryQuerySchema,
    response: eventHistoryPageSchema,
  },
  event: {
    ...get,
    path: "/event-history/:sequence",
    params: struct({ sequence: queryPositiveInt }),
    response: serverEventSchema,
  },
  source: { ...getDefinition, path: "/loopies/:slug/source", response: sourceArtifactSchema },
  runSource: { ...getRun, path: "/runs/:id/source", response: sourceArtifactSchema },
  secrets: { ...get, path: "/secrets", response: Schema.Array(Schema.String).pipe(Schema.mutable) },
  secretStatus: {
    ...get,
    path: "/secrets/status",
    response: struct({ backend: Schema.String, updatedAt: Schema.NullOr(isoDateTime) }),
  },
  putSecret: {
    method: "PUT",
    path: "/secrets/:name",
    params: struct({ name: Schema.String }),
    query: emptySchema,
    body: struct({ value: secretValueSchema }),
    response: struct({ name: Schema.String, saved: Schema.Literal(true) }),
  },
  importSecrets: {
    method: "POST",
    path: "/secrets/import",
    params: emptySchema,
    query: emptySchema,
    body: struct({
      entries: Schema.Array(struct({ name: Schema.String, value: secretValueSchema })).check(
        Schema.isMinLength(1),
      ),
      replace: Schema.Boolean,
    }),
    response: struct({ names: Schema.Array(Schema.String) }),
  },
  deleteSecret: {
    method: "DELETE",
    path: "/secrets/:name",
    params: struct({ name: Schema.String }),
    query: emptySchema,
    body: Schema.Undefined,
    response: struct({ name: Schema.String, removed: Schema.Literal(true) }),
  },
  generateTypes: {
    method: "POST",
    path: "/types",
    params: emptySchema,
    query: emptySchema,
    body: struct({
      binary: Schema.String,
      includeHelp: Schema.optional(Schema.Boolean),
      path: Schema.Array(Schema.String).pipe(Schema.mutable),
      name: Schema.NullOr(Schema.String),
    }),
    response: struct({
      source: Schema.String,
      warnings: Schema.Array(Schema.String).pipe(Schema.mutable),
      help: Schema.String,
    }),
  },
  resolveNamedHook: {
    ...runAction,
    path: "/runs/:id/hooks/:name",
    params: struct({ id: Schema.String, name: Schema.String }),
    body: resolveHookBodySchema,
  },
  catalog: {
    ...get,
    path: "/catalog",
    query: workspaceQuerySchema,
    response: Schema.Array(
      struct({
        slug: Schema.String,
        description: Schema.NullOr(Schema.String),
        workspace: Schema.String,
        scope: loopyViewSchema.fields.scope,
      }),
    ).pipe(Schema.mutable),
  },
  definition: {
    ...getDefinition,
    path: "/loopies/:slug/definition",
    response: struct({ revision: Schema.String, input: graphViewSchema.fields.input }),
  },
  saveRevision: {
    method: "PUT",
    path: "/loopies/:slug/definition",
    params: slugParamsSchema,
    query: emptySchema,
    body: saveRevisionBodySchema,
    response: struct({ revision: Schema.String }),
  },
  putLoopy: {
    method: "PUT",
    path: "/loopies/:slug",
    params: slugParamsSchema,
    query: emptySchema,
    body: putLoopyBodySchema,
    response: graphViewSchema,
  },
  graph: { ...getDefinition, path: "/loopies/:slug/graph", response: graphRevisionViewSchema },
  runGraph: { ...getRun, path: "/runs/:id/graph", response: graphRevisionViewSchema },
  scheduleOverview: { ...get, path: "/schedules/overview", response: scheduleOverviewSchema },
  schedules: {
    ...get,
    path: "/schedules",
    query: struct({
      ...workspaceQuerySchema.fields,
      scope: Schema.optional(Schema.Literal("all")),
    }),
    response: Schema.Array(scheduleViewSchema).pipe(Schema.mutable),
  },
  putSchedule: {
    method: "PUT",
    path: "/loopies/:slug/schedule",
    params: slugParamsSchema,
    query: workspaceQuerySchema,
    body: putScheduleBodySchema,
    response: scheduleViewSchema,
  },
  setScheduleEnabled: {
    method: "POST",
    path: "/loopies/:slug/schedule/enabled",
    params: slugParamsSchema,
    query: workspaceQuerySchema,
    body: scheduleEnabledBodySchema,
    response: scheduleViewSchema,
  },
  deleteSchedule: {
    method: "DELETE",
    path: "/loopies/:slug/schedule",
    params: slugParamsSchema,
    query: workspaceQuerySchema,
    body: Schema.Undefined,
    response: struct({ deleted: Schema.Literal(true) }),
  },
  loopies: {
    ...get,
    path: "/loopies",
    query: struct({
      ...workspaceQuerySchema.fields,
      payload: Schema.optional(Schema.Literal("omit")),
    }),
    response: Schema.Array(loopyViewSchema).pipe(Schema.mutable),
  },
  recentRuns: {
    ...get,
    path: "/recent-runs",
    query: struct({ slug: runFilterFields.slug, limit: runsQuerySchema.fields.limit }),
    response: Schema.Array(
      struct({
        id: Schema.String,
        slug: Schema.String,
        workspace: Schema.String,
        status: runStatusSchema,
        updatedAt: Schema.String,
      }),
    ).pipe(Schema.mutable),
  },
  runs: { ...get, path: "/runs", query: runsQuerySchema, response: runPageSchema },
  run: { ...getRun, path: "/runs/:id", response: runSnapshotViewSchema },
  logs: {
    ...getRun,
    path: "/runs/:id/logs",
    query: logsQuerySchema,
    response: Schema.Array(logRecordSchema).pipe(Schema.mutable),
  },
  startRun: {
    method: "POST",
    path: "/loopies/:slug/runs",
    params: slugParamsSchema,
    query: emptySchema,
    body: startRunBodySchema,
    response: runViewSchema,
  },
  pauseRun: { ...runAction, path: "/runs/:id/pause" },
  resumeRun: { ...runAction, path: "/runs/:id/resume" },
  cancelRun: { ...runAction, path: "/runs/:id/cancel" },
  resolveHook: {
    ...runAction,
    path: "/hooks/:token",
    params: struct({ token: Schema.String }),
    body: resolveHookBodySchema,
  },
  daemon: { ...get, path: "/daemon", response: daemonViewSchema },
  events: { ...get, path: "/events", query: eventsQuerySchema, response: serverEventSchema },
  cursor: { ...get, path: "/cursor", response: cursorViewSchema },
} as const satisfies Record<string, Route>;
