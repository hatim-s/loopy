import {
  durationMs,
  type ExecutionResult,
  executionKeyString,
  type Graph,
  type Json,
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

export function commitTurn(options: TurnOptions, event: EngineEvent) {
  return Effect.gen(function* () {
    const { store, graph, runId, token, input } = options;

    const run = yield* store.getRun(runId);

    const transition = step(
      graph,
      initialState(runId, input, yield* store.getNodeRuns(runId), {
        cancelling: run?.status === "cancelling",
      }),
      event,
    );

    const effects: StoreEffect[] = [];
    const work: HostWork[] = [];

    for (const effect of transition.effects) {
      if (effect.kind === "dispatch" || effect.kind === "sample" || effect.kind === "abort") {
        work.push(effect);
      } else {
        effects.push(effect);
      }
    }

    const applied = yield* store.apply({
      runId,
      token,
      effects,
      settleCount: transition.settledEffectCount,
      cancelling: transition.state.cancelling,
    });

    if (applied !== "applied") {
      return {
        disposition: { kind: applied },
        work: [],
        deadline: null,
        cancelling: false,
      } as const;
    }

    const disposition: TurnDisposition =
      transition.state.phase.kind === "finished"
        ? transition.state.phase
        : effects.some((effect) => effect.kind === "suspend_run")
          ? { kind: "suspended" }
          : { kind: "active" };

    return {
      disposition,
      work,
      deadline: nextDeadline(transition.state.nodeRuns),
      cancelling: transition.state.cancelling,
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
        error: result.error,
        logs: result.logs,
      }
    : { ...base, kind: "execution_completed", result };
}

// Rate admission follows persistence and never repeats started work.
export function admitDispatch(options: {
  graph: Graph;
  store: Store;
  dispatch: Dispatch;
  at: string;
}) {
  return Effect.gen(function* () {
    const { graph, store, dispatch, at } = options;
    const node = graph.nodes.find((node) => node.id === dispatch.executionKey.nodeId);

    if ((node?.kind !== "code" && node?.kind !== "command") || node.rateLimit === null) {
      return;
    }

    const limit = node.rateLimit;

    const acquired = yield* store.acquireRateLimit(
      limit.key,
      limit.limit,
      durationMs(limit.window),
      at,
    );

    if (!acquired.ok) {
      return {
        kind: "rate_limited",
        executionKey: dispatch.executionKey,
        attempt: dispatch.attempt,
        retryAt: acquired.retryAt,
        at,
      } satisfies EngineEvent;
    }
  });
}
