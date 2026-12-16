import { Data, type Effect, Schema } from "effect";
import { hashSchema, positiveInt, struct } from "./codec";
import type { ExecutionKey } from "./graph/key";
import { commandFlagSpecSchema, commandVariantsSchema } from "./graph/nodes";
import { jsonSchema } from "./json";

const dictionary = Schema.Record(Schema.String, Schema.mutableKey(jsonSchema));

export const DEFAULT_TIMEOUT_MS = 300_000;

export const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

// Covers worker startup, bundle staging and receipt publication around the attempt's own budget.
const ATTEMPT_GRACE_MS = 30_000;

/** Every setting is resolved, so executors never read graph nodes. */
export const executionSpecSchema = Schema.Union([
  struct({
    kind: Schema.Literal("code"),
    bundleHash: hashSchema,
    input: dictionary,
    timeoutMs: positiveInt,
  }),
  struct({
    kind: Schema.Literal("command"),
    key: Schema.String,
    argv: Schema.NonEmptyArray(Schema.String).pipe(Schema.mutable),
    flags: dictionary,
    flagSpec: Schema.NullOr(commandFlagSpecSchema),
    variants: commandVariantsSchema,
    cwd: Schema.NullOr(Schema.String),
    env: Schema.Record(Schema.String, Schema.mutableKey(Schema.String)),
    stdin: Schema.NullOr(Schema.String),
    timeoutMs: positiveInt,
    maxOutputBytes: positiveInt,
    okExitCodes: Schema.Array(Schema.Int).pipe(Schema.mutable),
    parse: Schema.NullOr(struct({ bundleHash: hashSchema, timeoutMs: positiveInt })),
  }),
]);

export type ExecutionSpec = Schema.Schema.Type<typeof executionSpecSchema>;

export type CommandSpec = Extract<ExecutionSpec, { kind: "command" }>;

export function attemptBudgetMs(spec: ExecutionSpec): number {
  const parse = spec.kind === "command" && spec.parse !== null ? spec.parse.timeoutMs : 0;

  return spec.timeoutMs + parse + ATTEMPT_GRACE_MS;
}

const EXECUTION_ERROR_CODES = [
  "execution",
  "exit",
  "protocol",
  "validation",
  "output_limit",
  "uncertain",
  // The run was cancelled before the attempt's worker claimed a receipt, so nothing ran.
  "cancelled",
] as const;

export const executionErrorSchema = struct({
  code: Schema.Literals(EXECUTION_ERROR_CODES),
  message: Schema.String,
});

export type ExecutionError = Schema.Schema.Type<typeof executionErrorSchema>;

export const attemptLogSchema = struct({ message: Schema.String, data: jsonSchema });

export type AttemptLog = Schema.Schema.Type<typeof attemptLogSchema>;

/** Publishes an ordered batch at its offset in the attempt's final receipt logs. */
export type PublishAttemptLogs = (
  index: number,
  logs: readonly AttemptLog[],
) => Effect.Effect<void, ExecutorError>;

const logs = Schema.Array(attemptLogSchema).pipe(Schema.mutable);

export const executionResultSchema = Schema.Union([
  struct({ kind: Schema.Literal("succeeded"), output: jsonSchema, logs }),
  struct({
    kind: Schema.Literal("failed"),
    error: executionErrorSchema,
    exitCode: Schema.NullOr(Schema.Int),
    logs,
  }),
]);

export type ExecutionResult = Schema.Schema.Type<typeof executionResultSchema>;

export const receiptSchema = Schema.Union([
  struct({ kind: Schema.Literal("none") }),
  struct({ kind: Schema.Literal("started") }),
  struct({ kind: Schema.Literal("finished"), result: executionResultSchema }),
]);

export type Receipt = Schema.Schema.Type<typeof receiptSchema>;

export interface Executor {
  /**
   * Idempotent per attempt: returns a finished result and waits for a started attempt to finish.
   * A cancel request (see isCancelRequest) stops the attempt and resolves with its result: a
   * receipt the worker finished, an uncertain failure for one it left started, or a `cancelled`
   * failure when it never started.
   */
  execute(
    executionKey: ExecutionKey,
    attempt: number,
    spec: ExecutionSpec,
    signal: AbortSignal,
    onLogs?: PublishAttemptLogs,
  ): Effect.Effect<ExecutionResult, ExecutorError>;
  lookup(executionKey: ExecutionKey, attempt: number): Effect.Effect<Receipt, ExecutorError>;
}

/**
 * The abort reason a host gives when a run is cancelled. Any other reason means the host lost the
 * attempt, as on shutdown or lease loss, and the attempt is left for reconciliation.
 */
export class ExecutionCancelled extends Error {
  constructor() {
    super("The run was cancelled.");
    this.name = "ExecutionCancelled";
  }
}

/** True when the signal asks the executor to stop the attempt and return its settled result. */
export function isCancelRequest(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason instanceof ExecutionCancelled;
}

export const EXECUTOR_OPERATIONS = ["receipt", "lookup", "execute", "secret"] as const;

/** Infrastructure failures never become durable node failures. Reconcile started work before retrying. */
export class ExecutorError extends Data.TaggedError("ExecutorError")<{
  operation: (typeof EXECUTOR_OPERATIONS)[number];
  cause: unknown;
  diagnostic?: string;
}> {}
