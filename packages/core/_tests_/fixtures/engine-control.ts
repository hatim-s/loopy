import type { ExecutionKey, Graph, Json } from "../../src";
import {
  type EngineEffect,
  type EngineEvent,
  type EngineState,
  initialState,
  step,
} from "../../src/engine";

export const at = "2026-10-20T00:00:00.000Z";

export const start = (graph: Graph, input: Json = {}) =>
  step(graph, initialState("run", input), { kind: "run_started", at });

export function dispatches(effects: EngineEffect[]) {
  return effects.filter((effect) => effect.kind === "dispatch");
}

export function onlyDispatch(turn: { effects: EngineEffect[] }) {
  const work = dispatches(turn.effects);
  const [dispatch] = work;

  if (!dispatch || work.length !== 1) {
    throw new Error(`Expected one dispatch, got ${work.length}.`);
  }

  return dispatch;
}

export function completed(
  executionKey: ExecutionKey,
  attempt: number,
  output: Json,
): Extract<EngineEvent, { kind: "execution_completed" }> {
  return {
    kind: "execution_completed",
    executionKey,
    attempt,
    at,
    result: { kind: "succeeded", output, logs: [] },
  };
}

export function complete(
  graph: Graph,
  state: EngineState,
  key: ExecutionKey,
  stdout: string,
  attempt = 1,
) {
  return step(graph, state, completed(key, attempt, { stdout, stderr: "", exitCode: 0 }));
}

export function failed(graph: Graph, state: EngineState, key: ExecutionKey, attempt = 1) {
  return step(graph, state, {
    kind: "execution_failed",
    executionKey: key,
    attempt,
    at,
    error: { code: "execution", message: "broken" },
    logs: [],
  });
}
