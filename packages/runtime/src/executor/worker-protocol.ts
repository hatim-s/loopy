import { decodeBoundary } from "@loopy/contract/worker";
import {
  type AttemptLog,
  attemptLogSchema,
  EXECUTION_MODES,
  EXECUTOR_OPERATIONS,
  ExecutorError,
  errorMessage,
  executionKeySchema,
  executionSpecSchema,
  positiveInt,
} from "@loopy/core";
import { Schema } from "effect";

export const executionError = (cause: unknown) =>
  new ExecutorError({ operation: "execute", cause });

const workerOptionsSchema = Schema.Struct({
  home: Schema.String,
  workspace: Schema.String,
  mode: Schema.Literals(EXECUTION_MODES),
  env: Schema.Record(Schema.String, Schema.String),
  bundles: Schema.Record(Schema.String, Schema.String),
});

export type WorkerOptions = typeof workerOptionsSchema.Type;

/** The daemon sends resolved artifacts and credentials over a private channel. */
export const workerRequestSchema = Schema.Struct({
  options: workerOptionsSchema,
  key: executionKeySchema,
  attempt: positiveInt,
  spec: executionSpecSchema,
  streamLogs: Schema.Boolean,
});

export type WorkerRequest = typeof workerRequestSchema.Type;

const MAX_FAILURE_MESSAGE = 2000;

const workerMessage = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("execute"), id: positiveInt, request: workerRequestSchema }),
  Schema.Struct({ kind: Schema.Literal("abort"), id: positiveInt, cancel: Schema.Boolean }),
]);

const workerReply = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("logs"),
    id: positiveInt,
    logs: Schema.Array(attemptLogSchema),
  }),
  Schema.Struct({ kind: Schema.Literal("finished"), id: positiveInt }),
  Schema.Struct({
    kind: Schema.Literal("executor_error"),
    id: positiveInt,
    operation: Schema.Literals(EXECUTOR_OPERATIONS),
    message: Schema.String.check(Schema.isMaxLength(MAX_FAILURE_MESSAGE)),
  }),
]);

export type WorkerMessage = typeof workerMessage.Type;

export type WorkerReply = typeof workerReply.Type;

export const decodeMessage = decodeBoundary(workerMessage);

export const decodeReply = decodeBoundary(workerReply);

export type ForwardLog = (log: AttemptLog) => void;

export type ForwardBatch = (logs: readonly AttemptLog[]) => void;

// Transport private diagnostics only. Never put a Cause or a secret in a domain receipt.
export function workerFailure(id: number, error: ExecutorError): WorkerReply {
  return {
    kind: "executor_error",
    id,
    operation: error.operation,
    message: (error.diagnostic ?? errorMessage(error.cause)).slice(0, MAX_FAILURE_MESSAGE),
  };
}
