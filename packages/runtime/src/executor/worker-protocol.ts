import { boundaryOptions } from "@loopy/contract";
import {
  type AttemptLog,
  attemptLogSchema,
  EXECUTION_MODES,
  EXECUTOR_OPERATIONS,
  type ExecutorError,
  errorMessage,
  executionKeySchema,
  executionSpecSchema,
  MAX_LOG_BYTES,
  outputBytes,
  positiveInt,
} from "@loopy/core";
import { Schema } from "effect";

const workerOptionsSchema = Schema.Struct({
  home: Schema.String,
  workspace: Schema.String,
  mode: Schema.Literals(EXECUTION_MODES),
  env: Schema.Record(Schema.String, Schema.String),
  bundles: Schema.Record(Schema.String, Schema.String),
});

export type WorkerOptions = typeof workerOptionsSchema.Type;

/** The daemon resolves artifacts and credentials and sends them over the private worker input. */
export const workerRequestSchema = Schema.Struct({
  options: workerOptionsSchema,
  key: executionKeySchema,
  attempt: positiveInt,
  spec: executionSpecSchema,
  streamLogs: Schema.Boolean,
});

export type WorkerRequest = typeof workerRequestSchema.Type;

const MAX_FAILURE_MESSAGE = 2000;

// Allow for frame envelopes and diagnostics in addition to the canonical log budget.
export const MAX_WORKER_OUTPUT_BYTES = 3 * MAX_LOG_BYTES;

const workerLogSchema = Schema.Struct({
  kind: Schema.Literal("log"),
  log: attemptLogSchema,
});

export type ForwardLog = (log: AttemptLog) => void;

/** Publish only the prefix limitLogs keeps intact. The receipt supplies any truncated record. */
export function boundedForward(forward: ForwardLog): ForwardLog {
  let remaining = MAX_LOG_BYTES;

  return (log) => {
    if (remaining < 64) {
      return;
    }

    remaining -= outputBytes(log);

    if (remaining >= 0) {
      forward(log);
    }
  };
}

const decodeWorkerLog = Schema.decodeUnknownExit(Schema.fromJsonString(workerLogSchema));

export function workerLog(line: string): AttemptLog | undefined {
  const decoded = decodeWorkerLog(line, boundaryOptions);

  return decoded._tag === "Success" ? decoded.value.log : undefined;
}

export function encodeWorkerLog(log: AttemptLog): string {
  return `${JSON.stringify({ kind: "log", log })}\n`;
}

/** Only the trusted worker writes stdout frames. Author output is captured separately. */
const workerFailureSchema = Schema.Struct({
  kind: Schema.Literal("executor_error"),
  operation: Schema.Literals(EXECUTOR_OPERATIONS),
  message: Schema.String.check(Schema.isMaxLength(MAX_FAILURE_MESSAGE)),
});

type WorkerFailure = typeof workerFailureSchema.Type;

const decodeWorkerFailure = Schema.decodeUnknownExit(Schema.fromJsonString(workerFailureSchema));

export function workerFailure(stdout: string): WorkerFailure | undefined {
  const output = stdout.trimEnd();
  const lastLine = output.slice(output.lastIndexOf("\n") + 1);
  const decoded = decodeWorkerFailure(lastLine, boundaryOptions);

  return decoded._tag === "Success" ? decoded.value : undefined;
}

export function encodeWorkerFailure(error: ExecutorError): string {
  const failure: WorkerFailure = {
    kind: "executor_error",
    operation: error.operation,
    message: (error.diagnostic ?? errorMessage(error.cause)).slice(0, MAX_FAILURE_MESSAGE),
  };

  return `${JSON.stringify(failure)}\n`;
}
