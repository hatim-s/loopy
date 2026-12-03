import type { ExecutionResult } from "@loopy/core";
import { code, loopy, parallel, wait } from "@loopy/sdk";
import { Deferred, Effect } from "effect";
import { withBundles } from "./compiled";
import { MemorySqlStore } from "./stores";

export const policySuccess: ExecutionResult = {
  kind: "succeeded",
  output: 42,
  logs: [{ message: "success", data: null }],
};

export const policyRetry: ExecutionResult = {
  kind: "failed",
  error: { code: "execution", message: "temporary" },
  exitCode: null,
  logs: [{ message: "retry", data: null }],
};

export function policyWork() {
  return code("work", {
    in: {},
    out: { kind: "value", type: "number" },
    module: "./work.ts",
    retry: { attempts: 2 },
  });
}

export function policyGraph() {
  const graph = loopy("policy", {
    input: {},
    run: () =>
      parallel({
        work: policyWork,
        approval: () => wait("approve", { payload: { kind: "value", type: "boolean" } }),
      }),
  });

  withBundles(graph);

  return graph;
}

/** Completes `retried` once a committed batch writes a retrying or rate-limited node. */
export class RetryGateStore extends MemorySqlStore {
  constructor(
    private readonly retried: Deferred.Deferred<void>,
    options: { leaseMs?: number } = {},
  ) {
    super(options);
  }

  override apply(batch: Parameters<MemorySqlStore["apply"]>[0]) {
    return super
      .apply(batch)
      .pipe(
        Effect.tap(() =>
          batch.effects.some(
            (effect) =>
              effect.kind === "write_node_run" &&
              (effect.nodeRun.status === "retrying" || effect.nodeRun.status === "rate_limited"),
          )
            ? Deferred.succeed(this.retried, undefined)
            : Effect.void,
        ),
      );
  }
}
