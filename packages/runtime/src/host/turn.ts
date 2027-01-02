import {
  type ExecutionResult,
  executionKeyString,
  type Graph,
  type Json,
  type NodeRun,
  type RunOutcome,
  type Store,
  type StoreEffect,
} from "@loopy/core";
import {
  type EngineEffect,
  type EngineEvent,
  initialState,
  nextDeadline,
  step,
} from "@loopy/core/engine";
import { Effect } from "effect";

export type Dispatch = Extract<EngineEffect, { kind: "dispatch" }>;

export type HostWork = Extract<EngineEffect, { kind: "dispatch" | "sample" | "abort" }>;

type TurnDisposition =
  | { kind: "active" }
  | { kind: "pausing" }
  /** A cancel request landed after this turn read the run, so only its settlement committed. */
  | { kind: "cancelling" }
  | { kind: "suspended" }
  | { kind: "finished"; outcome: RunOutcome };

export type TurnOptions = {
  store: Store;
  graph: Graph;
  runId: string;
  token: string;
  input: Json;
};

export function makeTurn(options: TurnOptions, claimedCancelling: boolean) {
  const { store, graph, runId, token } = options;
  const input = structuredClone(options.input);

  // The claim supplies the initial cancel flag. A later request fences apply below before any
  // new work can start, even if the request races this transition.
  let cancelling = claimedCancelling;
  let committed: WeakRef<NodeRun[]> | undefined;

  return Effect.fnUntraced(function* (event: EngineEvent) {
    const nodeRuns = committed?.deref() ?? structuredClone(yield* store.getNodeRuns(runId));
    const transition = step(graph, initialState(runId, input, nodeRuns, { cancelling }), event);
    const effects: StoreEffect[] = [];
    const work: HostWork[] = [];

    for (const effect of transition.effects) {
      if (effect.kind === "dispatch" || effect.kind === "sample" || effect.kind === "abort") {
        work.push(effect);
      } else {
        effects.push(effect);
      }
    }

    const { state } = transition;

    const applied = yield* store.apply({
      runId,
      token,
      // Only the new writes cross the adapter boundary. The snapshot stays private to this lease.
      effects: structuredClone(effects),
      settleCount: transition.settledEffectCount,
      cancelling: state.cancelling,
    });

    if (applied !== "applied") {
      committed = undefined;
      cancelling = applied === "cancelling";

      return {
        disposition: { kind: applied },
        work: [],
        deadline: null,
        cancelling,
      } as const;
    }

    const disposition: TurnDisposition =
      state.phase.kind === "finished"
        ? state.phase
        : effects.some((effect) => effect.kind === "suspend_run")
          ? { kind: "suspended" }
          : { kind: "active" };

    // Only hook resolution can change a node outside this owner. Reload while a hook
    // can fire, after a fenced turn, or when the collector reclaimed an idle snapshot.
    const reusable =
      disposition.kind === "active" && !state.nodeRuns.some((node) => node.status === "waiting");

    committed = reusable ? new WeakRef(state.nodeRuns) : undefined;
    cancelling = state.cancelling;

    return {
      disposition,
      work,
      deadline: disposition.kind === "active" ? nextDeadline(state.nodeRuns) : null,
      cancelling,
    };
  });
}

/** An abort shares the id of the dispatch it stops. */
export function workId(work: HostWork): string {
  return `${executionKeyString(work.executionKey)}/${work.kind === "sample" ? "sample" : work.attempt}`;
}

export function sampleEvent(work: Extract<HostWork, { kind: "sample" }>, at: string): EngineEvent {
  return {
    kind: "value_sampled",
    executionKey: work.executionKey,
    sample:
      work.valueKind === "uuid"
        ? { valueKind: "uuid", value: crypto.randomUUID() }
        : { valueKind: "random", value: Math.random() },
    at,
  };
}

export function completionEvent(
  dispatch: Dispatch,
  result: ExecutionResult,
  at: string,
): EngineEvent {
  const base = { executionKey: dispatch.executionKey, attempt: dispatch.attempt, at };

  return result.kind === "failed"
    ? {
        ...base,
        kind: "execution_failed",
        error: { ...result.error },
        logs: result.logs,
      }
    : {
        ...base,
        kind: "execution_completed",
        result: { ...result, output: structuredClone(result.output) },
      };
}
