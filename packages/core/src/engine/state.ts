import type { AttemptLog, ExecutionError, ExecutionResult } from "../executor";
import type { ExecutionKey } from "../graph/key";
import type { NodeRun } from "../graph/node-run";
import type { Json } from "../json";
import type { RunOutcome } from "../model";

export type EngineState = {
  runId: string;
  input: Json;
  nodeRuns: NodeRun[];
  /** Cancellation was requested. Hosts restore it from the run's `cancelling` status. */
  cancelling: boolean;
  phase: { kind: "active" } | { kind: "finished"; outcome: RunOutcome };
};

export type Sample = { valueKind: "uuid"; value: string } | { valueKind: "random"; value: number };

export type EngineEvent = { at: string } & (
  | { kind: "run_started" }
  | { kind: "value_sampled"; executionKey: ExecutionKey; sample: Sample }
  | {
      kind: "execution_completed";
      executionKey: ExecutionKey;
      attempt: number;
      result: Extract<ExecutionResult, { kind: "succeeded" }>;
    }
  | {
      kind: "execution_failed";
      executionKey: ExecutionKey;
      attempt: number;
      error: ExecutionError;
      logs: AttemptLog[];
    }
  | { kind: "rate_limited"; executionKey: ExecutionKey; attempt: number; retryAt: string }
  | { kind: "retry_due" }
  | { kind: "cancel_requested" }
);

export function initialState(
  runId: string,
  input: Json,
  nodeRuns: NodeRun[] = [],
  options: { cancelling?: boolean } = {},
): EngineState {
  return {
    runId,
    input,
    nodeRuns,
    cancelling: options.cancelling ?? false,
    phase: { kind: "active" },
  };
}

export function nextDeadline(nodeRuns: readonly NodeRun[]): string | null {
  let earliest: string | null = null;

  for (const run of nodeRuns) {
    let deadline: string | null;

    switch (run.status) {
      case "retrying":
      case "rate_limited":
        deadline = run.nextRetryAt;
        break;
      case "waiting":
      case "sleeping":
        deadline = run.wakeAt;
        break;
      default:
        continue;
    }

    if (deadline !== null && (earliest === null || deadline < earliest)) {
      earliest = deadline;
    }
  }

  return earliest;
}
