import type { ExecutionResult, NodeRun, StorageError, Store } from "@loopy/core";
import { code, loopy, parallel, sh, wait } from "@loopy/sdk";
import { Deferred, Effect } from "effect";
import { withBundles } from "./compiled";
import type { MemorySqlStore } from "./stores";
import { onCleanup } from "./test-scope";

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

export function policyGraph(mode: "retry" | "rate-limit") {
  const graph = loopy("policy", {
    input: {},
    run: () =>
      parallel({
        work: () =>
          mode === "retry"
            ? policyWork()
            : sh(["true"], { rateLimit: { key: "shared", limit: 1, window: "1m" } }),
        approval: () => wait("approve", { payload: { kind: "value", type: "boolean" } }),
      }),
  });

  return withBundles(graph);
}

export function twoSteps() {
  return withBundles(
    loopy("two-steps", {
      input: {},
      run: () => {
        code("first", { in: {}, out: { kind: "value", type: "number" }, module: "./work.ts" });

        return policyWork();
      },
    }),
  );
}

/** Land the request after the host read the run and before it commits the chosen turn. */
export function fenceTurn(
  store: MemorySqlStore,
  request: Effect.Effect<unknown, StorageError>,
  turn: "next" | "completion",
) {
  const apply = store.apply.bind(store);
  store.apply = (batch) => {
    const commit = apply(batch);

    if (turn === "completion" && !batch.effects.some((effect) => effect.kind === "write_log")) {
      return commit;
    }

    store.apply = apply;

    return Effect.andThen(request, commit);
  };
}

/** Subscribe before starting work so even a synchronous completion is observed. */
export function whenNode(store: Store, status: NodeRun["status"]) {
  const committed = Deferred.makeUnsafe<void>();
  onCleanup(
    store.subscribe((events) => {
      if (events.some((event) => event.entity === "node" && event.kind === status)) {
        Deferred.doneUnsafe(committed, Effect.void);
      }
    }),
  );

  return Deferred.await(committed);
}
